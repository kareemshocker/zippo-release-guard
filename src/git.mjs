import { execFile } from 'node:child_process';
import { realpath, stat, open } from 'node:fs/promises';
import path from 'node:path';

const MAX_OUTPUT = 4 * 1024 * 1024;
const HASH = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i;
const unknownDirty = () => ({ tracked: null, untracked: null, ignored: null });
const isWithin = (parent, candidate, equal = true) => {
  const relative = path.relative(parent, candidate);
  return (equal || relative !== '') && !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`);
};
const oneLine = value => value.endsWith('\n') ? value.slice(0, -1).replace(/\r$/, '') : value;

async function resolveAncestors(input) {
  let current = path.resolve(input);
  const suffix = [];
  for (;;) {
    try { return path.join(await realpath(current), ...suffix.reverse()); }
    catch (error) {
      if (error.code !== 'ENOENT') throw error;
      const parent = path.dirname(current);
      if (parent === current) throw error;
      suffix.push(path.basename(current));
      current = parent;
    }
  }
}

async function operationIn(gitDir) {
  const markers = [['rebase-merge', 'rebase'], ['rebase-apply', 'rebase'], ['MERGE_HEAD', 'merge'],
    ['CHERRY_PICK_HEAD', 'cherry-pick'], ['REVERT_HEAD', 'revert'], ['BISECT_LOG', 'bisect']];
  for (const [file, operation] of markers) {
    try { await stat(path.join(gitDir, file)); return operation; }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  // Multi-commit operations can retain a sequencer between individual commits.
  let handle;
  try {
    handle = await open(path.join(gitDir, 'sequencer', 'todo'), 'r');
    const buffer = Buffer.alloc(4096);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    const first = buffer.subarray(0, bytesRead).toString('utf8').split('\n').find(line => line.trim() && !line.startsWith('#')) || '';
    if (/^\s*revert\s/.test(first)) return 'revert';
    if (/^\s*pick\s/.test(first)) return 'cherry-pick';
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
  finally { if (handle) await handle.close(); }
  return null;
}

function gitEnvironment() {
  const env = { ...process.env };
  // A caller's GIT_DIR/WORK_TREE/INDEX_FILE must not redirect this inspection.
  for (const key of Object.keys(env)) if (key.startsWith('GIT_')) delete env[key];
  return {
    ...env,
    GIT_OPTIONAL_LOCKS: '0',
    GIT_TERMINAL_PROMPT: '0',
    GIT_ALLOW_PROTOCOL: 'file:http:https:ssh:git',
    GIT_SSH_COMMAND: 'ssh -oBatchMode=yes -oStrictHostKeyChecking=yes -oUpdateHostKeys=no',
    LC_ALL: 'C',
  };
}

function git(cwd, args, timeoutMs, extraConfig = []) {
  const argv = ['--no-pager', '--no-optional-locks',
    '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null',
    '-c', 'maintenance.auto=false', '-c', 'gc.auto=0',
    ...extraConfig.flatMap(value => ['-c', value]), ...args];
  return new Promise(resolve => {
    execFile('git', argv, { cwd, env: gitEnvironment(), encoding: 'utf8',
      timeout: timeoutMs, maxBuffer: MAX_OUTPUT, windowsHide: true }, (error, stdout) => {
      if (!error) return resolve({ ok: true, stdout });
      const reason = error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'
        ? 'Git output exceeded the inspection limit.'
        : error.killed ? 'Git inspection timed out.'
          : `Git read failed (${typeof error.code === 'number' ? `exit ${error.code}` : error.code || 'unknown error'}).`;
      // Raw Git diagnostics can include credentials from remote URLs.
      resolve({ ok: false, stdout: '', error: reason, code: error.code });
    });
  });
}

function countStatus(output) {
  const dirty = { tracked: 0, untracked: 0, ignored: 0 };
  const records = output.split('\0');
  for (let i = 0; i < records.length; i++) {
    const record = records[i];
    if (!record) continue;
    const xy = record.slice(0, 2);
    if (record.length < 4 || record[2] !== ' ') throw new Error('Unrecognized Git status output.');
    if (xy === '??') dirty.untracked++;
    else if (xy === '!!') dirty.ignored++;
    else {
      dirty.tracked++;
      // Porcelain -z puts the destination first, then the original rename path.
      if (/[RC]/.test(xy)) {
        if (!records[++i]) throw new Error('Incomplete Git rename record.');
      }
    }
  }
  return dirty;
}

function parseWorktrees(output) {
  const result = [];
  let item = null;
  for (const record of output.split('\0')) {
    if (!record) { if (item) result.push(item); item = null; continue; }
    if (record.startsWith('worktree ')) {
      if (item) result.push(item);
      item = { path: record.slice(9), head: null, branch: null, detached: false, locked: false, prunable: false };
    } else if (item && record.startsWith('HEAD ')) {
      const value = record.slice(5);
      item.head = HASH.test(value) && !/^0+$/.test(value) ? value : null;
    } else if (item && record.startsWith('branch ')) item.branch = record.slice(7).replace(/^refs\/heads\//, '');
    else if (item && record === 'detached') item.detached = true;
    else if (item && (record === 'locked' || record.startsWith('locked '))) item.locked = true;
    else if (item && (record === 'prunable' || record.startsWith('prunable '))) item.prunable = true;
  }
  if (item) result.push(item);
  return result;
}

async function pool(items, mapper, size = 4) {
  const output = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(size, items.length) }, async () => {
    for (;;) {
      const index = next++;
      if (index >= items.length) return;
      output[index] = await mapper(items[index]);
    }
  }));
  return output;
}

/** Read Git facts only. No fetch, index refresh, hooks, checkout or ref mutation. */
export async function inspectGit(project, { online = false, timeoutMs = 5000 } = {}) {
  const findings = [];
  const add = (code, severity, message, action) => findings.push({ code, severity, message, ...(action ? { action } : {}) });
  const result = {
    status: 'error', root: typeof project?.root === 'string' ? project.root : null,
    head: null, branch: null, operation: null, dirty: unknownDirty(), worktrees: [],
    remote: { status: 'error', name: project?.remote ?? null, branch: project?.branch ?? null, sha: null, observedAt: null },
    findings,
  };
  if (!project || typeof project.root !== 'string' || typeof project.worktreeRoot !== 'string' ||
      !path.isAbsolute(project.root) || !path.isAbsolute(project.worktreeRoot) ||
      typeof project.remote !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(project.remote) ||
      typeof project.branch !== 'string' || !project.branch || /[\x00-\x1f\x7f]/.test(project.branch) ||
      !Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 60000) {
    add('CONFIG_INVALID', 'error', 'An absolute project root, contained worktree root, named remote, branch and valid timeout are required.');
    return result;
  }
  let root, worktreeRoot;
  try {
    root = await realpath(project.root);
    result.root = root;
    if (!(await stat(root)).isDirectory()) throw new Error('not a directory');
    worktreeRoot = await resolveAncestors(project.worktreeRoot);
    if (!isWithin(path.resolve(project.root), path.resolve(project.worktreeRoot), false) || !isWithin(root, worktreeRoot, false)) {
      add('WORKTREE_ROOT_OUTSIDE_PROJECT', 'error', 'The configured worktree root resolves outside the project or equals the project root.', 'Choose a directory strictly inside this project; inspect symlinked ancestors.');
      return result;
    }
  } catch {
    add('ROOT_NOT_REPOSITORY', 'error', 'The project root or worktree policy path could not be resolved.', 'Check that the project exists and its policy path is accessible.');
    return result;
  }
  const [top, branchValid, remoteValid] = await Promise.all([
    git(root, ['rev-parse', '--show-toplevel'], timeoutMs),
    git(root, ['check-ref-format', `refs/heads/${project.branch}`], timeoutMs),
    git(root, ['check-ref-format', `refs/remotes/${project.remote}/zippo-check`], timeoutMs),
  ]);
  if (!top.ok) {
    add('ROOT_NOT_REPOSITORY', 'error', 'The configured root is not an accessible non-bare Git checkout.');
    return result;
  }
  try {
    if (await realpath(oneLine(top.stdout)) !== root) {
      add('ROOT_PATH_MISMATCH', 'error', 'The configured folder is a subdirectory of a different Git checkout.', 'Configure the exact Git top-level directory.');
      return result;
    }
  } catch {
    add('ROOT_PATH_MISMATCH', 'error', 'Git top-level identity could not be resolved.');
    return result;
  }
  if (!branchValid.ok || !remoteValid.ok) {
    add('CONFIG_INVALID', 'error', 'The configured branch or remote does not form a valid Git reference.');
    return result;
  }
  result.status = 'ok';
  const statusOf = async cwd => {
    const status = await git(cwd, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignored=traditional', '--ignore-submodules=none'], timeoutMs);
    if (status.ok) { try { return { dirty: countStatus(status.stdout), error: null }; } catch {} }
    return { dirty: unknownDirty(), error: status.error || 'Git status output could not be interpreted.' };
  };
  const [head, branch, listed, rootStatus, remoteExists, common, gitDir] = await Promise.all([
    git(root, ['rev-parse', '--verify', 'HEAD'], timeoutMs),
    git(root, ['symbolic-ref', '-q', '--short', 'HEAD'], timeoutMs),
    git(root, ['worktree', 'list', '--porcelain', '-z'], timeoutMs),
    statusOf(root),
    git(root, ['remote', 'get-url', '--', project.remote], timeoutMs),
    git(root, ['rev-parse', '--git-common-dir'], timeoutMs),
    git(root, ['rev-parse', '--absolute-git-dir'], timeoutMs),
  ]);
  let commonDir = null;
  try {
    if (!common.ok || !gitDir.ok) throw new Error('Git paths unavailable');
    commonDir = await realpath(path.resolve(root, oneLine(common.stdout)));
    result.operation = await operationIn(await realpath(oneLine(gitDir.stdout)));
    if (result.operation) add('GIT_OPERATION_IN_PROGRESS', 'error', `The configured checkout has a ${result.operation} operation in progress.`, 'Complete or review that operation before preparing a release; do not reset it automatically.');
  } catch {
    add('GIT_IDENTITY_UNKNOWN', 'unknown', 'Git directory identity or in-progress operation state could not be verified.');
  }
  result.head = head.ok && HASH.test(oneLine(head.stdout)) ? oneLine(head.stdout) : null;
  result.branch = branch.ok ? oneLine(branch.stdout) : null;
  result.dirty = rootStatus.dirty;
  if (rootStatus.error) add('GIT_STATUS_FAILED', 'unknown', `Working-copy changes could not be counted. ${rootStatus.error}`, 'Keep all checkout files until inspection succeeds.');
  if (!result.head) add('HEAD_UNKNOWN', 'unknown', 'No current commit could be established; the branch may not have its first commit yet.');

  if (!remoteExists.ok) {
    result.remote.error = 'The configured named remote is unavailable.';
    add('REMOTE_ERROR', 'unknown', result.remote.error, 'Check the named remote in this repository.');
  } else if (online) {
    const remote = await git(root, ['ls-remote', '--exit-code', '--refs', '--', project.remote, `refs/heads/${project.branch}`], timeoutMs,
      ['credential.helper=', 'credential.interactive=false', 'core.askPass=', `remote.${project.remote}.uploadpack=git-upload-pack`]);
    const matches = remote.ok ? remote.stdout.split('\n').map(line => line.split('\t'))
      .filter(([sha, ref]) => HASH.test(sha || '') && ref === `refs/heads/${project.branch}`) : [];
    if (matches.length === 1) result.remote = { ...result.remote, status: 'observed', sha: matches[0][0], observedAt: new Date().toISOString() };
    else {
      result.remote.error = remote.error || 'The exact configured remote branch was not returned.';
      add('REMOTE_ERROR', 'unknown', `The remote branch could not be observed. ${result.remote.error}`, 'Check remote access or retry an online inspection.');
    }
  } else {
    const cached = await git(root, ['rev-parse', '--verify', '--end-of-options', `refs/remotes/${project.remote}/${project.branch}^{commit}`], timeoutMs);
    result.remote = { ...result.remote, status: 'cached', sha: cached.ok && HASH.test(oneLine(cached.stdout)) ? oneLine(cached.stdout) : null };
    add('REMOTE_CACHED', 'unknown', result.remote.sha ? 'The remote revision comes from a cached tracking ref; its remote freshness is unknown.' : 'No cached tracking ref exists for the configured remote branch.', 'Use an online inspection to observe the remote without fetching.');
  }

  if (!listed.ok) {
    add('WORKTREE_LIST_FAILED', 'unknown', 'Linked worktrees could not be inventoried.', 'Preserve all checkout folders until their Git registrations can be read.');
    return result;
  }
  const worktrees = parseWorktrees(listed.stdout);
  const remoteCommit = result.remote.sha ? await git(root, ['cat-file', '-e', `${result.remote.sha}^{commit}`], timeoutMs) : null;
  result.worktrees = await pool(worktrees, async item => {
    const entry = { ...item, exists: false, insidePolicy: false, dirty: unknownDirty(), ahead: null, behind: null };
    let resolved;
    try {
      resolved = await resolveAncestors(item.path);
      entry.exists = (await stat(item.path)).isDirectory();
      entry.insidePolicy = resolved === root || isWithin(worktreeRoot, resolved);
    } catch {
      try { resolved = await resolveAncestors(item.path); entry.insidePolicy = resolved === root || isWithin(worktreeRoot, resolved); } catch {}
    }
    if (!entry.insidePolicy) add('WORKTREE_OUTSIDE_POLICY', 'error', `A registered worktree is outside the configured containment policy: ${item.path}`, 'Preserve it and review a relocation plan; this inspector does not move or delete it.');
    if (!entry.exists) {
      add('WORKTREE_UNAVAILABLE', 'unknown', `A registered worktree cannot be inspected: ${item.path}`, 'Locate its files or backups before deciding whether its registration is obsolete.');
      return entry;
    }
    if (resolved !== root) {
      const [checkoutTop, checkoutCommon] = await Promise.all([
        git(item.path, ['rev-parse', '--show-toplevel'], timeoutMs),
        git(item.path, ['rev-parse', '--git-common-dir'], timeoutMs),
      ]);
      let matches = false;
      try {
        matches = Boolean(commonDir && checkoutTop.ok && checkoutCommon.ok &&
          await realpath(oneLine(checkoutTop.stdout)) === resolved &&
          await realpath(path.resolve(item.path, oneLine(checkoutCommon.stdout))) === commonDir);
      } catch {}
      if (!matches) {
        add('WORKTREE_IDENTITY_UNKNOWN', 'unknown', `A registered path no longer proves the expected checkout identity: ${item.path}`, 'Preserve the directory and inspect its Git linkage before treating it as this worktree.');
        return entry;
      }
    }
    const inspected = resolved === root ? rootStatus : await statusOf(item.path);
    entry.dirty = inspected.dirty;
    if (inspected.error && resolved !== root) add('GIT_STATUS_FAILED', 'unknown', `Changes could not be counted in worktree ${item.path}.`, 'Preserve its contents until inspection succeeds.');
    if (entry.locked) add('WORKTREE_LOCKED', 'warning', `A registered worktree is locked: ${item.path}`, 'Respect its existing ownership; do not remove its lock automatically.');
    if (entry.head && result.remote.sha && remoteCommit?.ok) {
      const counts = await git(root, ['rev-list', '--left-right', '--count', `${entry.head}...${result.remote.sha}`], timeoutMs);
      const values = counts.ok ? counts.stdout.trim().split(/\s+/).map(Number) : [];
      if (values.length === 2 && values.every(value => Number.isSafeInteger(value) && value >= 0)) [entry.ahead, entry.behind] = values;
    }
    if (entry.ahead === null && result.remote.sha) add('ANCESTRY_UNKNOWN', 'unknown', `Ancestry against the selected remote revision is unavailable for ${item.path}.`, 'Missing local commit objects are not evidence of lost work; inspect history separately.');
    return entry;
  });
  return result;
}
