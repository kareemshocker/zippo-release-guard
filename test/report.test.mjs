import test from 'node:test';
import assert from 'node:assert/strict';
import { renderText, renderHtml, redactReport, EVIDENCE_DISCLAIMER } from '../src/report.mjs';

const SHA = 'a'.repeat(40);
const OTHER_SHA = 'b'.repeat(40);
const ARTIFACT = 'c'.repeat(64);
const DATE = '2026-12-02T03:00:00.000Z';

function fixture() {
  return {
    schemaVersion: 1,
    tool: 'zippo-release-guard',
    generatedAt: DATE,
    mode: 'online',
    status: 'aligned',
    evidence: 'An original evidence note.',
    projects: [{
      id: 'example-project',
      status: 'aligned',
      expectedCommit: SHA,
      local: {
        status: 'ok',
        head: SHA,
        branch: 'private-feature',
        dirty: { tracked: 0, untracked: 0, ignored: 2 },
        worktrees: [{
          path: '/private/work/example',
          head: SHA,
          branch: 'private-feature',
          insidePolicy: true,
          dirty: { tracked: 0, untracked: 0, ignored: 2 },
          ahead: 0,
          behind: 0,
        }],
      },
      remote: { status: 'observed', sha: SHA, observedAt: DATE },
      surfaces: [
        { name: 'Public web', role: 'web', status: 'observed', commit: SHA, observedAt: DATE, version: '1.2.3', sourceDirty: false, artifactSha256: ARTIFACT },
        { name: 'API', role: 'server', status: 'observed', commit: SHA, observedAt: DATE },
      ],
      findings: [],
    }],
  };
}

test('redaction removes nested private details without mutating the source report', () => {
  const report = fixture();
  report.demo = true;
  report.privateToken = 'SECRET_TOKEN';
  report.evidence = 'SECRET_TOKEN and /private/evidence.txt';
  report.projects[0].root = '/private/project-root';
  report.projects[0].local.files = [{ path: '/private/file.txt', content: 'PRIVATE_FILE_CONTENT' }];
  report.projects[0].local.worktrees[0].files = [{ path: '/private/file.txt' }];
  report.projects[0].remote.name = 'private-remote';
  report.projects[0].remote.branch = 'private-release-branch';
  report.projects[0].remote.url = 'https://secret-token@private.example/repo';
  report.projects[0].remote.error = 'PRIVATE_CONNECTION_ERROR';
  report.projects[0].surfaces[0].name = 'https://internal.example/secret-surface';
  report.projects[0].surfaces[0].source = 'https://secret-token@private.example/version';
  report.projects[0].surfaces[0].error = 'PRIVATE_RUNTIME_ERROR';
  report.projects[0].surfaces[0].version = 'branch-private-feature';
  report.projects[0].surfaces[1].role = 'private-role-label';
  report.projects[0].findings = [{
    code: 'LOCAL_DIRTY', severity: 'error',
    message: 'Found PRIVATE_FILE_CONTENT in /private/project-root',
    action: 'Open https://secret-token@private.example/repo',
    filenames: ['private-file.txt'],
  }];
  const before = structuredClone(report);
  const redacted = redactReport(report);
  assert.deepEqual(report, before);
  assert.notEqual(redacted, report);
  assert.notEqual(redacted.projects[0].local.dirty, report.projects[0].local.dirty);
  assert.equal(redacted.demo, true);
  assert.equal(redacted.evidence, EVIDENCE_DISCLAIMER);
  assert.equal(redacted.projects[0].id, report.projects[0].id);
  assert.equal(redacted.projects[0].local.status, 'ok');
  assert.equal(redacted.projects[0].expectedCommit, SHA);
  assert.equal(redacted.projects[0].remote.sha, SHA);
  assert.equal(redacted.projects[0].local.dirty.ignored, 2);
  assert.equal(redacted.projects[0].findings[0].code, 'LOCAL_DIRTY');
  assert.equal(redacted.projects[0].surfaces[0].name, 'Web');
  assert.equal(redacted.projects[0].surfaces[1].name, 'Surface 2');
  assert.equal(redacted.projects[0].surfaces[0].sourceDirty, false);
  assert.equal(redacted.projects[0].surfaces[0].artifactSha256, ARTIFACT);
  const serialized = JSON.stringify(redacted);
  for (const secret of ['SECRET_TOKEN', '/private/', 'private-feature', 'PRIVATE_FILE_CONTENT',
    'private-remote', 'private-release-branch', 'private.example', 'PRIVATE_CONNECTION_ERROR',
    'internal.example', 'PRIVATE_RUNTIME_ERROR', 'private-role-label', 'private-file.txt']) {
    assert.ok(!serialized.includes(secret), 'Leaked private detail: ' + secret);
  }
  redacted.projects[0].local.dirty.tracked = 9;
  assert.equal(report.projects[0].local.dirty.tracked, 0);
});

test('redaction retains safe machine codes and replaces unknown diagnostic prose', () => {
  const report = fixture();
  report.projects[0].findings = [
    { code: 'FUTURE_CHECK', severity: 'warning', message: 'secret first detail', action: 'secret action' },
    { code: '../../private/diagnostic', severity: 'invalid', message: 'secret second detail' },
  ];
  report.projects[0].remote.sha = 'https://private.example/secret';
  report.projects[0].surfaces[0].artifactSha256 = 'not-a-digest';
  report.projects[0].surfaces[0].observedAt = '/private/time';
  const result = redactReport(report);
  assert.equal(result.projects[0].findings[0].code, 'FUTURE_CHECK');
  assert.match(result.projects[0].findings[0].message, /private diagnostic has been omitted/);
  assert.equal(result.projects[0].findings[1].code, 'UNCLASSIFIED_FINDING');
  assert.equal(result.projects[0].findings[1].severity, 'unknown');
  assert.equal(result.projects[0].remote.sha, null);
  assert.equal(result.projects[0].surfaces[0].observedAt, null);
  assert.ok(!Object.hasOwn(result.projects[0].surfaces[0], 'artifactSha256'));
  assert.ok(!JSON.stringify(result).includes('secret'));
});

test('all known finding codes receive their specific public messages', () => {
  const report = fixture();
  const codes = ['LOCAL_UNAVAILABLE', 'REMOTE_NOT_OBSERVED', 'TARGET_UNKNOWN', 'REMOTE_NOT_TARGET',
    'LOCAL_NOT_TARGET', 'LOCAL_DIRTY', 'IGNORED_DATA_PRESENT', 'WORKTREE_DATA_PRESENT',
    'SAVED_EVIDENCE_ONLY', 'RUNTIME_NOT_OBSERVED', 'RUNTIME_NOT_TARGET', 'RUNTIME_DIRTY_SOURCE',
    'ARTIFACT_NOT_TARGET', 'OFFLINE_EVIDENCE', 'PROJECT_ROOT_OVERLAP', 'CONFIG_INVALID',
    'ROOT_NOT_REPOSITORY', 'ROOT_PATH_MISMATCH', 'WORKTREE_ROOT_OUTSIDE_PROJECT',
    'WORKTREE_OUTSIDE_POLICY', 'WORKTREE_UNAVAILABLE', 'GIT_STATUS_FAILED',
    'REMOTE_CACHED', 'REMOTE_ERROR', 'ANCESTRY_UNKNOWN', 'HEAD_UNKNOWN',
    'WORKTREE_LIST_FAILED', 'WORKTREE_LOCKED', 'GIT_OPERATION_IN_PROGRESS',
    'GIT_IDENTITY_UNKNOWN', 'WORKTREE_IDENTITY_UNKNOWN'];
  report.projects[0].findings = codes.map(code => ({ code, severity: 'unknown', message: 'private original' }));
  for (const finding of redactReport(report).projects[0].findings) {
    assert.ok(!finding.message.includes('private diagnostic has been omitted'), finding.code);
    assert.ok(finding.action.length > 15, finding.code);
  }
});

test('human output escapes terminal, line-control and directionality characters', () => {
  const report = fixture();
  const controls = '\u001b[2J\u009b31m\u009dtitle\u009c\u0007\n\r\t\u202e';
  report.projects[0].id = 'Project' + controls;
  report.projects[0].local.branch = 'Branch' + controls;
  report.projects[0].local.worktrees[0].path = '/example' + controls;
  report.projects[0].surfaces[0].name = 'Surface' + controls;
  report.projects[0].surfaces[0].source = 'source' + controls;
  report.projects[0].surfaces[0].error = 'error' + controls;
  report.projects[0].findings = [{ code: 'TEST' + controls, severity: 'warning', message: 'message' + controls, action: 'action' + controls }];
  const output = renderText(report);
  assert.ok(!/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202e]/.test(output));
  for (const escaped of ['\\u001b', '\\u009b', '\\u009d', '\\u009c', '\\u0007', '\\u000a', '\\u000d', '\\u0009', '\\u202e']) {
    assert.ok(output.includes(escaped), 'Missing escaped form: ' + escaped);
  }
  assert.ok(output.endsWith('\n'));
});

test('HTML escapes every user-derived field and never creates executable markup or dynamic attributes', () => {
  const report = fixture();
  const attack = '"><img src=x onerror=alert(1)><script>alert("x")</script>&\'';
  report.projects[0].id = attack;
  report.projects[0].local.branch = attack;
  report.projects[0].local.head = attack;
  report.projects[0].expectedCommit = attack;
  report.projects[0].local.worktrees[0].path = attack;
  report.projects[0].local.worktrees[0].branch = attack;
  report.projects[0].local.worktrees[0].head = attack;
  report.projects[0].surfaces[0].name = attack;
  report.projects[0].surfaces[0].role = attack;
  report.projects[0].surfaces[0].source = attack;
  report.projects[0].surfaces[0].version = attack;
  report.projects[0].surfaces[0].error = attack;
  report.projects[0].findings = [{ code: attack, severity: attack, message: attack, action: attack }];
  const page = renderHtml(report);
  assert.ok(!/<(?:script|img|iframe|form|link)\b/i.test(page));
  assert.ok(!page.includes(attack));
  assert.ok(page.includes('&lt;img src=x onerror=alert(1)&gt;'));
  assert.ok(page.includes('&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;'));
  assert.ok(page.includes('&amp;&#39;'));
  assert.match(page, /id="project-1"/);
  assert.ok(!page.includes('id="' + attack));
  assert.match(page, /Content-Security-Policy/);
  assert.match(page, /default-src &#39;none&#39;/);
  assert.equal((page.match(/<style>/g) || []).length, 1);
  assert.equal((page.match(/<\/style>/g) || []).length, 1);
});

test('aligned online report names local, remote and arbitrary configured runtime surfaces', () => {
  const report = fixture();
  report.projects[0].surfaces.push({
    name: 'Background processor', role: 'worker', status: 'observed', commit: SHA, observedAt: DATE,
  });
  const output = renderText(report);
  assert.match(output, /Release aligned/);
  assert.match(output, /Local checkout: Matches release/);
  assert.match(output, /Remote branch: Matches release/);
  assert.match(output, /Public web: Matches release/);
  assert.match(output, /API: Matches release/);
  assert.match(output, /Background processor: Matches release/);
  assert.ok(!output.includes('undefined'));
  const page = renderHtml(report);
  for (const name of ['Local checkout', 'Remote branch', 'Public web', 'API', 'Background processor']) {
    assert.ok(page.includes('<h3>' + name + '</h3>'), name);
  }
  assert.ok(page.includes(SHA));
  assert.ok(page.includes(ARTIFACT));
});

test('saved or cached observations are prominently incomplete even if supplied report status says aligned', () => {
  const report = fixture();
  report.projects[0].remote.status = 'cached';
  report.projects[0].surfaces[0].status = 'file';
  const text = renderText(report);
  const page = renderHtml(report);
  assert.match(text, /Evidence incomplete/);
  assert.match(text, /Cached observation/);
  assert.match(text, /Saved evidence/);
  assert.match(page, /Incomplete evidence needs attention/);
  assert.match(page, /Current agreement is not fully verified/);
  assert.ok(!page.includes('<h1>Release aligned</h1>'));
  assert.ok(!page.includes('<h3>Matches release</h3>'));
});

test('error findings keep drift prominent while incomplete observations are also disclosed', () => {
  const report = fixture();
  report.projects[0].surfaces[1].commit = OTHER_SHA;
  report.projects[0].surfaces[0].status = 'skipped';
  report.projects[0].findings.push({
    code: 'RUNTIME_NOT_TARGET', severity: 'error',
    message: 'The server differs.', action: 'Review the deployed artifact.',
  });
  const page = renderHtml(report);
  assert.match(page, /<h1>Release drift detected<\/h1>/);
  assert.match(page, /Incomplete evidence needs attention/);
  assert.match(page, /Different revision/);
  assert.match(page, /Review the deployed artifact/);
  assert.match(renderText(report), /\[ERROR\] RUNTIME_NOT_TARGET/);
});

test('empty and malformed reports remain readable without asserting release alignment', () => {
  for (const report of [undefined, null, {}, { projects: [] }, { projects: [null] }]) {
    assert.match(renderText(report), /Evidence incomplete/);
    assert.match(renderHtml(report), /Evidence incomplete/);
    assert.ok(!renderHtml(report).includes('<h1>Release aligned</h1>'));
  }
  const page = renderHtml({ mode: 'offline', status: 'unknown', projects: [{ id: 'Empty', findings: [] }] });
  assert.match(page, /Commit not recorded/);
  assert.match(page, /No worktree observations/);
  assert.match(page, /No detailed findings/);
});

test('synthetic demonstrations stay unmistakable after redaction and in both renderers', () => {
  const report = fixture();
  report.demo = true;
  const safe = redactReport(report);
  assert.equal(safe.demo, true);
  assert.match(renderText(safe), /SYNTHETIC DEMONSTRATION/);
  assert.match(renderHtml(safe), /Synthetic demonstration/);
  assert.match(renderHtml(safe), /not a check of a real project or deployment/);
  assert.ok(!renderHtml(fixture()).includes('Synthetic demonstration'));
});

test('offline evidence and local inspection errors cannot render as complete alignment', () => {
  const offline = fixture();
  offline.mode = 'offline';
  assert.match(renderText(offline), /Evidence incomplete/);
  const unavailable = fixture();
  unavailable.projects[0].local.status = 'error';
  assert.match(renderHtml(unavailable), /<h1>Evidence incomplete<\/h1>/);
  assert.match(renderHtml(unavailable), /Not observed/);
});
