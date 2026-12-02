import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, appendFileSync, readFileSync, rmSync, symlinkSync, existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { inspectGit } from '../src/git.mjs';

const ENV = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_TERMINAL_PROMPT: '0', GIT_AUTHOR_NAME: 'Zippo Test', GIT_AUTHOR_EMAIL: 'test@example.invalid',
  GIT_COMMITTER_NAME: 'Zippo Test', GIT_COMMITTER_EMAIL: 'test@example.invalid' };
function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, env: ENV, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}
function fixture(t) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'zippo-git-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bare = path.join(dir, 'remote.git');
  const root = path.join(dir, 'project space');
  mkdirSync(bare);
  git(bare, 'init', '--bare');
  git(dir, 'clone', bare, root);
  git(root, 'checkout', '-b', 'main');
  writeFileSync(path.join(root, '.gitignore'), 'ignored.txt\nignored-dir/\n.zippo/\n');
  writeFileSync(path.join(root, 'tracked.txt'), 'original\n');
  git(root, 'add', '.gitignore', 'tracked.txt');
  git(root, 'commit', '-m', 'Initial fixture');
  git(root, 'push', '-u', 'origin', 'main');
  git(bare, 'symbolic-ref', 'HEAD', 'refs/heads/main');
  const config = { id: 'fixture', root, remote: 'origin', branch: 'main', worktreeRoot: path.join(root, '.zippo', 'worktrees') };
  return { dir, bare, root, config, sha: git(root, 'rev-parse', 'HEAD') };
}

test('counts tracked, untracked and ignored files without modifying any of them', async t => {
  const f = fixture(t);
  appendFileSync(path.join(f.root, 'tracked.txt'), 'dirty\n');
  writeFileSync(path.join(f.root, 'new.txt'), 'untracked');
  writeFileSync(path.join(f.root, 'ignored.txt'), 'private ignored data');
  mkdirSync(path.join(f.root, 'ignored-dir'));
  writeFileSync(path.join(f.root, 'ignored-dir', 'nested.txt'), 'nested ignored data');
  const index = readFileSync(path.join(f.root, '.git', 'index'));
  const snapshot = await inspectGit(f.config);
  assert.equal(snapshot.status, 'ok');
  assert.equal(snapshot.head, f.sha);
  assert.equal(snapshot.branch, 'main');
  assert.deepEqual(snapshot.dirty, { tracked: 1, untracked: 1, ignored: 2 });
  assert.equal(snapshot.remote.status, 'cached');
  assert.equal(snapshot.remote.sha, f.sha);
  assert.equal(snapshot.remote.observedAt, null);
  assert.ok(snapshot.findings.some(x => x.code === 'REMOTE_CACHED' && x.severity === 'unknown'));
  assert.deepEqual(readFileSync(path.join(f.root, '.git', 'index')), index);
  assert.equal(readFileSync(path.join(f.root, 'ignored.txt'), 'utf8'), 'private ignored data');
  assert.equal(readFileSync(path.join(f.root, 'new.txt'), 'utf8'), 'untracked');
});

test('inventories contained and outside worktrees without treating feature commits as a mismatch', async t => {
  const f = fixture(t);
  const inner = path.join(f.config.worktreeRoot, 'feature');
  const outer = path.join(f.dir, 'outer-tree');
  git(f.root, 'worktree', 'add', '-b', 'feature', inner);
  git(f.root, 'worktree', 'add', '-b', 'outside', outer);
  appendFileSync(path.join(inner, 'tracked.txt'), 'feature work\n');
  git(inner, 'commit', '-am', 'Feature commit');
  const featureSha = git(inner, 'rev-parse', 'HEAD');
  git(f.root, 'worktree', 'lock', '--reason', 'active fixture owner', outer);
  const snapshot = await inspectGit(f.config);
  const feature = snapshot.worktrees.find(x => x.path === inner);
  const outside = snapshot.worktrees.find(x => x.path === outer);
  assert.equal(snapshot.status, 'ok');
  assert.equal(feature.insidePolicy, true);
  assert.equal(feature.head, featureSha);
  assert.equal(feature.branch, 'feature');
  assert.equal(feature.ahead, 1);
  assert.equal(feature.behind, 0);
  assert.equal(outside.insidePolicy, false);
  assert.equal(outside.locked, true);
  assert.ok(snapshot.findings.some(x => x.code === 'WORKTREE_OUTSIDE_POLICY'));
  assert.ok(snapshot.findings.some(x => x.code === 'WORKTREE_LOCKED'));
  assert.equal(snapshot.findings.some(x => /branch.*mismatch|different.*sha/i.test(x.message)), false);
  assert.equal(git(inner, 'rev-parse', 'HEAD'), featureSha);
  assert.ok(existsSync(path.join(outer, 'tracked.txt')));
});

test('reports the actual feature branch at the configured root', async t => {
  const f = fixture(t);
  git(f.root, 'checkout', '-b', 'in-progress');
  appendFileSync(path.join(f.root, 'tracked.txt'), 'feature\n');
  git(f.root, 'commit', '-am', 'In progress');
  const snapshot = await inspectGit(f.config);
  assert.equal(snapshot.branch, 'in-progress');
  assert.equal(snapshot.remote.branch, 'main');
  assert.equal(snapshot.worktrees.find(x => x.path === f.root).ahead, 1);
  assert.equal(snapshot.findings.some(x => x.severity === 'error'), false);
});

test('refuses a configured subdirectory and a worktree root outside the project', async t => {
  const f = fixture(t);
  const sub = path.join(f.root, 'subdir');
  mkdirSync(sub);
  const nested = await inspectGit({ ...f.config, root: sub, worktreeRoot: path.join(sub, '.zippo', 'worktrees') });
  assert.equal(nested.status, 'error');
  assert.ok(nested.findings.some(x => x.code === 'ROOT_PATH_MISMATCH'));
  const external = await inspectGit({ ...f.config, worktreeRoot: path.join(f.dir, 'external') });
  assert.equal(external.status, 'error');
  assert.ok(external.findings.some(x => x.code === 'WORKTREE_ROOT_OUTSIDE_PROJECT'));
});

test('resolves existing symlink ancestors before accepting a not-yet-created worktree root', { skip: process.platform === 'win32' }, async t => {
  const f = fixture(t);
  const outside = path.join(f.dir, 'outside-data');
  mkdirSync(outside);
  symlinkSync(outside, path.join(f.root, '.zippo'), 'dir');
  const snapshot = await inspectGit(f.config);
  assert.equal(snapshot.status, 'error');
  assert.ok(snapshot.findings.some(x => x.code === 'WORKTREE_ROOT_OUTSIDE_PROJECT'));
  assert.equal(existsSync(path.join(outside, 'worktrees')), false);
});

test('a missing registered worktree stays unknown without being pruned or called clean', async t => {
  const f = fixture(t);
  const missing = path.join(f.config.worktreeRoot, 'missing');
  git(f.root, 'worktree', 'add', '-b', 'missing', missing);
  rmSync(missing, { recursive: true, force: true });
  const before = git(f.root, 'worktree', 'list', '--porcelain');
  const snapshot = await inspectGit(f.config);
  const item = snapshot.worktrees.find(x => x.path === missing);
  assert.equal(item.exists, false);
  assert.equal(item.insidePolicy, true);
  assert.deepEqual(item.dirty, { tracked: null, untracked: null, ignored: null });
  assert.equal(item.ahead, null);
  assert.ok(snapshot.findings.some(x => x.code === 'WORKTREE_UNAVAILABLE' && x.severity === 'unknown'));
  assert.equal(git(f.root, 'worktree', 'list', '--porcelain'), before);
});

test('distinguishes stale cached refs from an exact live remote observation without fetching', async t => {
  const f = fixture(t);
  const writer = path.join(f.dir, 'remote-writer');
  git(f.dir, 'clone', f.bare, writer);
  appendFileSync(path.join(writer, 'tracked.txt'), 'remote advancement\n');
  git(writer, 'commit', '-am', 'Remote advance');
  git(writer, 'push', 'origin', 'main');
  const advanced = git(writer, 'rev-parse', 'HEAD');
  const offline = await inspectGit(f.config);
  const online = await inspectGit(f.config, { online: true });
  assert.equal(offline.remote.status, 'cached');
  assert.equal(offline.remote.sha, f.sha);
  assert.equal(online.remote.status, 'observed');
  assert.equal(online.remote.sha, advanced);
  assert.ok(Number.isFinite(Date.parse(online.remote.observedAt)));
  assert.equal(online.worktrees[0].ahead, null);
  assert.equal(online.worktrees[0].behind, null);
  assert.ok(online.findings.some(x => x.code === 'ANCESTRY_UNKNOWN'));
  assert.equal(git(f.root, 'rev-parse', 'refs/remotes/origin/main'), f.sha);
  assert.equal(git(f.root, 'rev-parse', 'HEAD'), f.sha);
  assert.equal(existsSync(path.join(f.root, '.git', 'FETCH_HEAD')), false);
});

test('porcelain NUL records preserve rename parsing even with newline filenames', async t => {
  const f = fixture(t);
  const original = 'original\nname.txt';
  const renamed = 'renamed\nname.txt';
  writeFileSync(path.join(f.root, original), 'rename me\n');
  git(f.root, 'add', original);
  git(f.root, 'commit', '-m', 'File with newline');
  git(f.root, 'mv', original, renamed);
  const snapshot = await inspectGit(f.config);
  assert.equal(snapshot.dirty.tracked, 1);
  assert.equal(snapshot.dirty.untracked, 0);
  assert.equal(readFileSync(path.join(f.root, renamed), 'utf8'), 'rename me\n');
});

test('inspection does not invoke a repository fsmonitor hook', { skip: process.platform === 'win32' }, async t => {
  const f = fixture(t);
  const marker = path.join(f.dir, 'hook-ran');
  const hook = path.join(f.dir, 'fsmonitor.cjs');
  writeFileSync(hook, `#!/usr/bin/env node\nrequire('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ran');\n`, { mode: 0o755 });
  git(f.root, 'config', 'core.fsmonitor', hook);
  const snapshot = await inspectGit(f.config);
  assert.equal(snapshot.status, 'ok');
  assert.equal(existsSync(marker), false);
});

test('a registered worktree path replaced by another repository is not reported as clean', async t => {
  const f = fixture(t);
  const replaced = path.join(f.config.worktreeRoot, 'replaced');
  git(f.root, 'worktree', 'add', '-b', 'replaced', replaced);
  rmSync(replaced, { recursive: true, force: true });
  mkdirSync(replaced);
  git(replaced, 'init');
  writeFileSync(path.join(replaced, 'other.txt'), 'unrelated repository');
  git(replaced, 'add', 'other.txt');
  git(replaced, 'commit', '-m', 'Unrelated initial commit');
  const snapshot = await inspectGit(f.config);
  const item = snapshot.worktrees.find(x => x.path === replaced);
  assert.equal(item.exists, true);
  assert.deepEqual(item.dirty, { tracked: null, untracked: null, ignored: null });
  assert.equal(item.ahead, null);
  assert.ok(snapshot.findings.some(x => x.code === 'WORKTREE_IDENTITY_UNKNOWN'));
  assert.equal(readFileSync(path.join(replaced, 'other.txt'), 'utf8'), 'unrelated repository');
});

test('a clean pending merge is blocked and all other Git operation markers are recognized', async t => {
  const f = fixture(t);
  git(f.root, 'checkout', '-b', 'empty-topic');
  git(f.root, 'commit', '--allow-empty', '-m', 'Same tree, new topic commit');
  git(f.root, 'checkout', 'main');
  git(f.root, 'merge', '--no-commit', '--no-ff', 'empty-topic');
  const merged = await inspectGit(f.config);
  assert.equal(merged.dirty.tracked, 0);
  assert.equal(merged.operation, 'merge');
  assert.ok(merged.findings.some(x => x.code === 'GIT_OPERATION_IN_PROGRESS' && x.severity === 'error'));
  assert.ok(existsSync(path.join(f.root, '.git', 'MERGE_HEAD')));
  git(f.root, 'merge', '--abort');
  for (const [marker, expected, directory] of [
    ['rebase-merge', 'rebase', true], ['rebase-apply', 'rebase', true],
    ['CHERRY_PICK_HEAD', 'cherry-pick', false], ['REVERT_HEAD', 'revert', false], ['BISECT_LOG', 'bisect', false],
  ]) {
    const file = path.join(f.root, '.git', marker);
    if (directory) mkdirSync(file); else writeFileSync(file, `${f.sha}\n`);
    try { assert.equal((await inspectGit(f.config)).operation, expected); }
    finally { rmSync(file, { recursive: true, force: true }); }
  }
});

test('operation detection uses a linked checkout Git directory rather than assuming .git is a directory', async t => {
  const f = fixture(t);
  const linked = path.join(f.config.worktreeRoot, 'linked-operation');
  git(f.root, 'worktree', 'add', '-b', 'linked-operation', linked);
  const marker = git(linked, 'rev-parse', '--git-path', 'CHERRY_PICK_HEAD');
  writeFileSync(path.resolve(linked, marker), `${f.sha}\n`);
  const snapshot = await inspectGit({ ...f.config, root: linked, worktreeRoot: path.join(linked, '.zippo', 'worktrees') });
  assert.equal(snapshot.operation, 'cherry-pick');
  assert.ok(snapshot.findings.some(x => x.code === 'GIT_OPERATION_IN_PROGRESS'));
  assert.ok(existsSync(path.resolve(linked, marker)));
});
