/**
 * Pure renderers and an allowlist-based sharing projection for Zippo reports.
 * No IO, network access, scripts, or mutation of the supplied report.
 */

const REPORT_STATUSES = new Set(['aligned', 'drift', 'unknown']);
const SEVERITIES = new Set(['error', 'unknown', 'warning']);
const REMOTE_STATUSES = new Set(['observed', 'cached', 'error']);
const SURFACE_STATUSES = new Set(['observed', 'file', 'error', 'skipped']);
const LOCAL_STATUSES = new Set(['ok', 'observed', 'error', 'unknown', 'unavailable']);

export const EVIDENCE_DISCLAIMER = 'This report records observations at the stated times. Matching commit identifiers do not prove application correctness, complete rollout, or cryptographic authenticity. Saved and cached observations do not establish current live state.';

const PUBLIC_FINDINGS = Object.freeze({
  LOCAL_UNAVAILABLE: ['The local checkout could not be inspected.', 'Restore access to the intended checkout and repeat the check.'],
  REMOTE_NOT_OBSERVED: ['The configured remote revision was not freshly observed.', 'Read the remote revision again before assessing release agreement.'],
  TARGET_UNKNOWN: ['The intended release commit could not be established.', 'Choose an explicit release revision and verify that it resolves to a commit.'],
  REMOTE_NOT_TARGET: ['The observed remote revision differs from the intended release.', 'Review the remote and intended release before planning synchronization.'],
  LOCAL_NOT_TARGET: ['The local checkout differs from the intended release.', 'Preserve outstanding work and review the intended checkout revision.'],
  LOCAL_DIRTY: ['The local checkout contains changes outside its recorded commit.', 'Review and preserve those changes before reporting a clean release checkout.'],
  IGNORED_DATA_PRESENT: ['Ignored local data is present.', 'Review ignored data before any cleanup; ignored data may still be valuable.'],
  WORKTREE_DATA_PRESENT: ['A linked worktree contains local data or changes.', 'Review and preserve worktree contents before any cleanup.'],
  SAVED_EVIDENCE_ONLY: ['An application observation came from a saved file.', 'Obtain a fresh runtime observation to verify current deployment state.'],
  RUNTIME_NOT_OBSERVED: ['A configured application surface could not be observed.', 'Restore the build-identity observation and repeat the check.'],
  RUNTIME_NOT_TARGET: ['An application reports a different commit from the intended release.', 'Inspect the deployed artifact and rollout before planning a correction.'],
  RUNTIME_DIRTY_SOURCE: ['An application build reports source changes outside its recorded commit.', 'Identify the exact build inputs before treating the commit as complete provenance.'],
  ARTIFACT_NOT_TARGET: ['Artifact evidence differs from the intended release.', 'Compare the artifact record with the selected release before deployment.'],
  OFFLINE_EVIDENCE: ['The check used offline evidence.', 'Run a fresh online check when current remote and runtime agreement is required.'],
  PROJECT_ROOT_OVERLAP: ['Declared project directories overlap.', 'Review the project boundaries and declare the intended ownership of each directory.'],
  CONFIG_INVALID: ['Project configuration could not be validated.', 'Review the private configuration locally and repeat the check.'],
  ROOT_NOT_REPOSITORY: ['A declared project directory is not a Git repository.', 'Select the intended repository root.'],
  ROOT_PATH_MISMATCH: ['The resolved repository root differs from the declared project root.', 'Review the declared root and filesystem resolution.'],
  WORKTREE_ROOT_OUTSIDE_PROJECT: ['A worktree root resolves outside the declared project boundary.', 'Review the containment policy and preserve the worktree before making changes.'],
  WORKTREE_OUTSIDE_POLICY: ['A linked worktree is outside the permitted directories.', 'Review its location and preserve its contents before planning a move.'],
  WORKTREE_UNAVAILABLE: ['A registered worktree could not be inspected.', 'Check that the worktree is accessible before assessing or cleaning it up.'],
  GIT_STATUS_FAILED: ['Git could not report checkout status.', 'Review the local Git diagnostic privately and repeat the check.'],
  REMOTE_CACHED: ['The remote revision is cached rather than freshly observed.', 'Read the remote revision again to establish current agreement.'],
  REMOTE_ERROR: ['The remote revision could not be read.', 'Restore access to the configured remote and repeat the check.'],
  ANCESTRY_UNKNOWN: ['The relationship between recorded commits could not be established.', 'Obtain the required commit history before judging inclusion or divergence.'],
  HEAD_UNKNOWN: ['The current checkout commit could not be established.', 'Check that the selected checkout has a valid current commit.'],
  WORKTREE_LIST_FAILED: ['Linked worktrees could not be inventoried.', 'Preserve checkout directories until their registrations can be inspected.'],
  WORKTREE_LOCKED: ['A registered worktree has an existing lock.', 'Respect its ownership and review the lock before considering any cleanup.'],
  GIT_OPERATION_IN_PROGRESS: ['The selected checkout has an unfinished Git operation.', 'Review or complete the operation before preparing a release.'],
  GIT_IDENTITY_UNKNOWN: ['Repository identity or operation state could not be verified.', 'Inspect the checkout linkage and pending operations before assessing release readiness.'],
  WORKTREE_IDENTITY_UNKNOWN: ['A registered path could not be verified as the expected worktree.', 'Preserve the directory and inspect its Git linkage before treating it as that worktree.'],
});

const string = value => typeof value === 'string' ? value : '';
const list = value => Array.isArray(value) ? value : [];
const statusOf = value => REPORT_STATUSES.has(value) ? value : 'unknown';
const countOf = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
const commitOf = value => typeof value === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(value) ? value : null;
const countsOf = dirty => ({
  tracked: countOf(dirty?.tracked),
  untracked: countOf(dirty?.untracked),
  ignored: countOf(dirty?.ignored),
});
const timestampOf = value => {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(value)) return null;
  const date = new Date(value);
  return Number.isNaN(date.valueOf()) ? null : date.toISOString();
};
const codeOf = value => typeof value === 'string' && /^[A-Z0-9][A-Z0-9_.:-]{0,99}$/i.test(value) ? value : 'UNCLASSIFIED_FINDING';
const publicFinding = code => PUBLIC_FINDINGS[code.toUpperCase().replace(/[.-]/g, '_')] || [
  'A check requires attention; its private diagnostic has been omitted.',
  'Review the corresponding diagnostic locally before changing repository or deployment state.',
];

/**
 * Return a shareable projection, with a cloned input and no retained references.
 * IDs are deliberately preserved because they are labels chosen by the user.
 * Everything else is allowlisted. Error bodies, paths, URLs, branch names,
 * arbitrary version labels, per-file data, and unknown properties are omitted.
 */
export function redactReport(report) {
  const copy = structuredClone(report);
  const result = {
    schemaVersion: 1,
    tool: 'zippo-release-guard',
    generatedAt: timestampOf(copy?.generatedAt),
    mode: copy?.mode === 'online' ? 'online' : 'offline',
    status: statusOf(copy?.status),
    evidence: EVIDENCE_DISCLAIMER,
    projects: list(copy?.projects).map((project, projectIndex) => {
      const roleCounts = new Map();
      return {
        id: typeof project?.id === 'string' ? project.id : 'project-' + (projectIndex + 1),
        status: statusOf(project?.status),
        expectedCommit: commitOf(project?.expectedCommit),
        local: {
          status: LOCAL_STATUSES.has(project?.local?.status) ? project.local.status : (commitOf(project?.local?.head) ? 'ok' : 'unknown'),
          head: commitOf(project?.local?.head),
          dirty: countsOf(project?.local?.dirty),
          worktrees: list(project?.local?.worktrees).map(worktree => ({
            head: commitOf(worktree?.head),
            insidePolicy: typeof worktree?.insidePolicy === 'boolean' ? worktree.insidePolicy : null,
            dirty: countsOf(worktree?.dirty),
            ahead: countOf(worktree?.ahead),
            behind: countOf(worktree?.behind),
          })),
        },
        remote: {
          status: REMOTE_STATUSES.has(project?.remote?.status) ? project.remote.status : 'error',
          sha: commitOf(project?.remote?.sha),
          observedAt: timestampOf(project?.remote?.observedAt),
        },
        surfaces: list(project?.surfaces).map((surface, surfaceIndex) => {
          const role = ['web', 'server'].includes(surface?.role) ? surface.role : 'surface';
          const ordinal = (roleCounts.get(role) || 0) + 1;
          roleCounts.set(role, ordinal);
          const label = role === 'web' ? 'Web' : role === 'server' ? 'Server' : 'Surface';
          const publicSurface = {
            name: label + (role === 'surface' ? ' ' + (surfaceIndex + 1) : ordinal > 1 ? ' ' + ordinal : ''),
            role,
            status: SURFACE_STATUSES.has(surface?.status) ? surface.status : 'skipped',
            commit: commitOf(surface?.commit),
            observedAt: timestampOf(surface?.observedAt),
          };
          if (typeof surface?.sourceDirty === 'boolean') publicSurface.sourceDirty = surface.sourceDirty;
          if (typeof surface?.artifactSha256 === 'string' && /^[a-f0-9]{64}$/i.test(surface.artifactSha256)) {
            publicSurface.artifactSha256 = surface.artifactSha256;
          }
          return publicSurface;
        }),
        findings: list(project?.findings).map(finding => {
          const code = codeOf(finding?.code);
          const [message, action] = publicFinding(code);
          return { code, severity: SEVERITIES.has(finding?.severity) ? finding.severity : 'unknown', message, action };
        }),
      };
    }),
  };
  if (copy?.demo === true) result.demo = true;
  return result;
}

/** Escape controls in user-derived text, while keeping renderer line breaks. */
function terminal(value) {
  return String(value ?? '').replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g,
    char => '\\u' + char.charCodeAt(0).toString(16).padStart(4, '0'));
}

function html(value) {
  return terminal(value).replace(/[&<>"']/g, char => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[char]));
}

function dateLabel(value) {
  const timestamp = timestampOf(value);
  return timestamp ? timestamp.replace('T', ' ').replace(/\.000Z$/, ' UTC').replace('Z', ' UTC') : 'Not recorded';
}

function dirtyLabel(dirty) {
  const counts = countsOf(dirty);
  return ['tracked', 'untracked', 'ignored'].map(key =>
    (counts[key] === null ? '?' : counts[key]) + ' ' + key).join(' · ');
}

function incompleteProject(project) {
  return statusOf(project?.status) === 'unknown' ||
    !commitOf(project?.expectedCommit) ||
    !commitOf(project?.local?.head) ||
    ['error', 'unknown', 'unavailable'].includes(project?.local?.status) ||
    project?.remote?.status !== 'observed' ||
    !commitOf(project?.remote?.sha) ||
    list(project?.surfaces).length === 0 ||
    list(project?.surfaces).some(surface => surface?.status !== 'observed' || !commitOf(surface?.commit)) ||
    list(project?.findings).some(finding => finding?.severity === 'unknown');
}

function displayStatus(report) {
  if (statusOf(report?.status) === 'drift' || list(report?.projects).some(project => projectStatus(project) === 'drift')) return 'drift';
  if (statusOf(report?.status) === 'unknown' || report?.mode !== 'online' ||
      list(report?.projects).length === 0 || list(report?.projects).some(incompleteProject)) return 'unknown';
  return 'aligned';
}

function projectStatus(project) {
  return statusOf(project?.status) === 'drift' || list(project?.findings).some(finding => finding?.severity === 'error')
    ? 'drift' : incompleteProject(project) ? 'unknown' : 'aligned';
}

const STATUS_TEXT = Object.freeze({
  aligned: 'Release aligned',
  drift: 'Release drift detected',
  unknown: 'Evidence incomplete',
});
const STATUS_HELP = Object.freeze({
  aligned: 'The recorded revisions agree with the intended release.',
  drift: 'At least one check found a release or workspace inconsistency.',
  unknown: 'Current release agreement could not be established from all required observations.',
});

function observationState(commit, expected, observationStatus) {
  if (observationStatus === 'cached') return { tone: 'unknown', label: 'Cached observation' };
  if (observationStatus === 'file') return { tone: 'unknown', label: 'Saved evidence' };
  if (observationStatus !== 'observed' || !commitOf(commit)) return { tone: 'unknown', label: 'Not observed' };
  if (!commitOf(expected)) return { tone: 'unknown', label: 'Target unknown' };
  return commit.toLowerCase() === expected.toLowerCase()
    ? { tone: 'aligned', label: 'Matches release' }
    : { tone: 'drift', label: 'Different revision' };
}

function surfaceCards(project) {
  const local = project?.local || {};
  const localState = observationState(local.head, project?.expectedCommit,
    local.status === 'error' || local.status === 'unavailable' ? 'error' : 'observed');
  if (countOf(local.dirty?.tracked) > 0 || countOf(local.dirty?.untracked) > 0) {
    localState.tone = 'drift';
    localState.label = 'Changes present';
  }
  const cards = [{
    title: 'Local checkout', role: 'Local', commit: local.head, ...localState,
    details: [dirtyLabel(local.dirty), string(local.branch) ? 'Branch: ' + local.branch : ''].filter(Boolean),
  }, {
    title: 'Remote branch', role: 'Remote', commit: project?.remote?.sha,
    ...observationState(project?.remote?.sha, project?.expectedCommit, project?.remote?.status),
    details: ['Observed: ' + dateLabel(project?.remote?.observedAt)],
  }];
  const surfaces = list(project?.surfaces).slice();
  if (surfaces.length === 0) {
    surfaces.push({ name: 'Web', role: 'web', status: 'skipped' }, { name: 'Server', role: 'server', status: 'skipped' });
  }
  for (const surface of surfaces) {
    const details = ['Observed: ' + dateLabel(surface?.observedAt)];
    if (typeof surface?.sourceDirty === 'boolean') details.push('Build source: ' + (surface.sourceDirty ? 'Uncommitted changes reported' : 'Clean commit reported'));
    if (string(surface?.artifactSha256)) details.push('Artifact SHA-256: ' + surface.artifactSha256);
    if (string(surface?.version)) details.push('Version: ' + surface.version);
    if (string(surface?.source)) details.push('Source: ' + surface.source);
    if (string(surface?.error)) details.push('Observation issue: ' + surface.error);
    const state = observationState(surface?.commit, project?.expectedCommit, surface?.status);
    if (surface?.sourceDirty === true) {
      state.tone = 'drift';
      state.label = 'Build source has changes';
    }
    cards.push({
      title: string(surface?.name) || 'Application surface',
      role: string(surface?.role) || 'Application',
      commit: surface?.commit,
      ...state,
      details,
    });
  }
  return cards;
}

export function renderText(report) {
  const projects = list(report?.projects);
  const status = displayStatus(report);
  const lines = [
    'ZIPPO · RELEASE VERIFICATION',
    STATUS_TEXT[status],
    STATUS_HELP[status],
    '',
    'Checked: ' + dateLabel(report?.generatedAt),
    'Mode: ' + (report?.mode === 'online' ? 'Online observations' : 'Offline observations'),
  ];
  if (report?.demo === true) lines.splice(1, 0, 'SYNTHETIC DEMONSTRATION · These are example observations, not a check of a real deployment.');
  if (projects.length === 0) lines.push('', 'No projects were included. There is no release evidence to assess.');
  for (const [projectIndex, project] of projects.entries()) {
    lines.push('', terminal(project?.id || 'Project ' + (projectIndex + 1)) + ' · ' + STATUS_TEXT[projectStatus(project)],
      'Intended release: ' + terminal(project?.expectedCommit || 'Unknown'));
    for (const card of surfaceCards(project)) {
      lines.push('  ' + terminal(card.title) + ': ' + terminal(card.label),
        '    Commit: ' + terminal(card.commit || 'Not recorded'));
      for (const detail of card.details) lines.push('    ' + terminal(detail));
    }
    const worktrees = list(project?.local?.worktrees);
    lines.push('  Worktrees: ' + worktrees.length);
    for (const [worktreeIndex, worktree] of worktrees.entries()) {
      const location = string(worktree?.path) || 'Worktree ' + (worktreeIndex + 1);
      const containment = worktree?.insidePolicy === true ? 'inside policy' : worktree?.insidePolicy === false ? 'outside policy' : 'location unverified';
      lines.push('    ' + terminal(location) + ' · ' + containment,
        '      ' + dirtyLabel(worktree?.dirty) + ' · ahead ' + (countOf(worktree?.ahead) ?? '?') + ' / behind ' + (countOf(worktree?.behind) ?? '?'));
      if (string(worktree?.branch)) lines.push('      Branch: ' + terminal(worktree.branch));
      if (string(worktree?.head)) lines.push('      Commit: ' + terminal(worktree.head));
    }
    const findings = list(project?.findings);
    lines.push('  Findings: ' + findings.length);
    for (const finding of findings) {
      lines.push('    [' + terminal(finding?.severity || 'unknown').toUpperCase() + '] ' +
        terminal(finding?.code || 'UNCLASSIFIED_FINDING') + ': ' + terminal(finding?.message || 'A check requires attention.'));
      if (string(finding?.action)) lines.push('      Next step: ' + terminal(finding.action));
    }
  }
  lines.push('', EVIDENCE_DISCLAIMER);
  return lines.join('\n') + '\n';
}

const CSS = [
  ':root{color-scheme:light;--ink:#182a3c;--muted:#627386;--line:#dfe7ed;--paper:#f3f6f8;--teal:#0e766e;--teal-bg:#e4f5f0;--red:#a72d39;--red-bg:#ffedf0;--amber:#8c5814;--amber-bg:#fff4df}',
  '*{box-sizing:border-box}body{margin:0;background:var(--paper);color:var(--ink);font:15px/1.55 -apple-system,BlinkMacSystemFont,Segoe UI,Helvetica,Arial,sans-serif}main{max-width:1320px;margin:auto;padding:40px 32px 56px}h1,h2,h3,p{margin-top:0}h1{font-size:clamp(28px,4vw,45px);line-height:1.1;letter-spacing:-1.3px;margin-bottom:14px}h2{font-size:24px;line-height:1.25;letter-spacing:-.4px;margin-bottom:8px}h3{font-size:15px;margin-bottom:10px}.eyebrow{text-transform:uppercase;font-size:11px;font-weight:800;letter-spacing:2px}.muted{color:var(--muted)}.mono,code{font-family:ui-monospace,SFMono-Regular,Consolas,Liberation Mono,monospace}.hero{background:#122b3b;color:#f5fafc;padding:34px 36px;border-radius:22px;position:relative;overflow:hidden}.hero .eyebrow{color:#8ad8ca;margin-bottom:20px}.hero .sub{max-width:760px;color:#c2d3df;margin-bottom:20px}.hero-meta{display:flex;gap:12px 24px;flex-wrap:wrap;font-size:12px;color:#b9cbd7}.hero-meta strong{color:#eaf3f7;font-weight:600}.badge{display:inline-flex;align-items:center;gap:7px;border-radius:30px;padding:5px 11px;font-size:11px;font-weight:800;line-height:1.4}.badge:before{content:"";height:6px;width:6px;background:currentColor;border-radius:50%;flex:none}.aligned{color:var(--teal);background:var(--teal-bg)}.drift{color:var(--red);background:var(--red-bg)}.unknown,.warning{color:var(--amber);background:var(--amber-bg)}.demo{border:2px solid #bd6a0a;background:#fff1cf;color:#703c00;border-radius:12px;padding:15px 20px;margin-bottom:18px}.demo strong{display:block;font-size:16px}.demo p{margin:4px 0 0}.notice{border:1px solid #e7c98f;background:#fffaef;color:#694c1b;border-radius:13px;padding:16px 20px;margin-top:20px}.notice strong{display:block;margin-bottom:4px}.notice p{margin:0;font-size:13px}.summary{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:13px;margin:23px 0}.stat{background:#fff;border:1px solid var(--line);border-radius:13px;padding:17px 20px}.stat b{font-size:29px;line-height:1.1;display:block;letter-spacing:-.8px}.stat span{color:var(--muted);font-size:12px}.project{background:#fff;border:1px solid var(--line);border-radius:18px;margin-top:22px;padding:27px;box-shadow:0 4px 16px #102a4310}.project-heading{display:flex;justify-content:space-between;align-items:flex-start;gap:20px;margin-bottom:19px}.project-heading .eyebrow{color:var(--muted);margin-bottom:5px}.project-heading h2{overflow-wrap:anywhere}.target{display:flex;align-items:center;gap:13px;flex-wrap:wrap;padding:11px 15px;background:#f4f7f9;border:1px solid var(--line);border-radius:9px;font-size:11px;margin-bottom:18px}.target span{font-weight:700;color:var(--muted);white-space:nowrap}.target code{overflow-wrap:anywhere;font-size:11px;color:#284860}.surfaces{display:grid;grid-template-columns:repeat(auto-fit,minmax(205px,1fr));gap:12px}.surface{border:1px solid var(--line);border-radius:12px;padding:17px;min-width:0}.surface .eyebrow{color:var(--muted);font-size:10px;letter-spacing:1.2px}.surface h3{margin:6px 0 10px;overflow-wrap:anywhere}.surface .hash{font-size:10px;color:#52677a;overflow-wrap:anywhere;display:block;margin:14px 0 9px}.surface .detail{font-size:11px;color:var(--muted);margin:4px 0;overflow-wrap:anywhere}.section-heading{display:flex;justify-content:space-between;align-items:center;margin:24px 0 11px}.section-heading h3{margin:0}.count{font-size:11px;color:var(--muted);background:#f0f4f7;border-radius:18px;padding:2px 8px}.worktrees{overflow-x:auto;border:1px solid var(--line);border-radius:11px}table{border-collapse:collapse;width:100%;font-size:12px}th,td{text-align:left;padding:12px 14px;vertical-align:top;border-bottom:1px solid var(--line)}th{background:#f5f8fa;color:var(--muted);font-size:10px;text-transform:uppercase;letter-spacing:.6px}tr:last-child td{border-bottom:0}.location{min-width:170px;max-width:410px;overflow-wrap:anywhere}.cell-sub{display:block;color:var(--muted);font-size:10px;margin-top:4px;overflow-wrap:anywhere}.findings{display:grid;gap:9px}.finding{border:1px solid var(--line);border-left:4px solid #d5a853;border-radius:10px;padding:14px 16px}.finding.error{border-left-color:var(--red)}.finding p{margin:5px 0 0;font-size:13px;overflow-wrap:anywhere}.finding .action{color:#52677a;font-size:12px}.finding-top{display:flex;align-items:center;gap:9px;flex-wrap:wrap}.finding-code{font-size:10px;color:var(--muted);overflow-wrap:anywhere}.empty{padding:18px;color:var(--muted);background:#f6f8fa;border:1px dashed var(--line);border-radius:10px;font-size:13px}.foot{margin-top:26px;font-size:11px;color:var(--muted);padding:0 3px}.foot strong{display:block;color:#4c6478;font-size:11px;margin-bottom:5px}.foot p{margin:0}',
  '@media(max-width:720px){main{padding:18px 14px 30px}.hero{padding:25px 22px;border-radius:16px}.summary{grid-template-columns:repeat(2,minmax(0,1fr))}.project{padding:19px 15px}.project-heading{flex-direction:column;gap:10px}.surfaces{grid-template-columns:repeat(2,minmax(0,1fr))}.surface{padding:13px}.hero-meta{gap:7px 15px}.target{align-items:flex-start}}',
  '@media(max-width:440px){.surfaces{grid-template-columns:1fr}.summary{gap:8px}.stat{padding:13px 15px}.stat b{font-size:25px}.hero{padding:22px 18px}}',
  '@media print{body{background:#fff}main{padding:0;max-width:none}.hero{color:#122b3b;background:#eef4f6;break-inside:avoid}.hero .eyebrow,.hero .sub,.hero-meta,.hero-meta strong{color:#3b5668}.project{box-shadow:none;break-inside:avoid}.surface,.finding,.stat{break-inside:avoid}.worktrees{overflow:visible}.summary{margin:15px 0}.project{margin-top:15px}.notice{break-inside:avoid}}',
].join('\n');

function badge(tone, label) {
  const safeTone = ['aligned', 'drift', 'unknown', 'warning'].includes(tone) ? tone : 'unknown';
  return '<span class="badge ' + safeTone + '">' + html(label) + '</span>';
}

function cardHtml(card) {
  return '<section class="surface"><div class="eyebrow">' + html(card.role) +
    '</div><h3>' + html(card.title || card.role) + '</h3>' + badge(card.tone, card.label) +
    '<code class="hash">' + html(card.commit || 'Commit not recorded') + '</code>' +
    card.details.map(detail => '<p class="detail">' + html(detail) + '</p>').join('') + '</section>';
}

function worktreeHtml(worktree, index) {
  const policy = worktree?.insidePolicy === true ? ['aligned', 'Inside policy'] :
    worktree?.insidePolicy === false ? ['drift', 'Outside policy'] : ['unknown', 'Unverified'];
  const location = string(worktree?.path) || 'Worktree ' + (index + 1);
  const branch = string(worktree?.branch);
  return '<tr><td class="location">' + html(location) +
    (branch ? '<span class="cell-sub">Branch: ' + html(branch) + '</span>' : '') +
    '<code class="cell-sub">' + html(worktree?.head || 'Commit not recorded') + '</code></td>' +
    '<td>' + badge(...policy) + '</td><td>' + html(dirtyLabel(worktree?.dirty)) + '</td>' +
    '<td>' + (countOf(worktree?.ahead) ?? '?') + ' / ' + (countOf(worktree?.behind) ?? '?') + '</td></tr>';
}

function findingHtml(finding) {
  const severity = SEVERITIES.has(finding?.severity) ? finding.severity : 'unknown';
  const tone = severity === 'error' ? 'drift' : 'unknown';
  const label = severity === 'error' ? 'Mismatch' : severity === 'warning' ? 'Review' : 'Incomplete evidence';
  return '<article class="finding ' + severity + '"><div class="finding-top">' + badge(tone, label) +
    '<span class="finding-code mono">' + html(finding?.code || 'UNCLASSIFIED_FINDING') + '</span></div>' +
    '<p>' + html(finding?.message || 'A check requires attention.') + '</p>' +
    (string(finding?.action) ? '<p class="action"><strong>Next step:</strong> ' + html(finding.action) + '</p>' : '') +
    '</article>';
}

function projectHtml(project, index) {
  const worktrees = list(project?.local?.worktrees);
  const findings = list(project?.findings);
  const status = projectStatus(project);
  const cards = surfaceCards(project);
  return [
    '<article class="project" id="project-' + (index + 1) + '">',
    '<div class="project-heading"><div><div class="eyebrow">Project ' + (index + 1) + '</div><h2>' +
      html(project?.id || 'Untitled project') + '</h2></div>' + badge(status, STATUS_TEXT[status]) + '</div>',
    '<div class="target"><span>INTENDED RELEASE</span><code>' + html(project?.expectedCommit || 'Not established') + '</code></div>',
    '<div class="surfaces">' + cards.map(cardHtml).join('') + '</div>',
    incompleteProject(project) ? '<aside class="notice"><strong>Current agreement is not fully verified</strong><p>One or more observations are missing, cached, or supplied from a saved file. Review the findings before treating this release as verified.</p></aside>' : '',
    '<div class="section-heading"><h3>Worktrees &amp; local data</h3><span class="count">' + worktrees.length + ' recorded</span></div>',
    worktrees.length ? '<div class="worktrees"><table><thead><tr><th>Worktree</th><th>Location policy</th><th>Local data</th><th>Ahead / behind</th></tr></thead><tbody>' +
      worktrees.map(worktreeHtml).join('') + '</tbody></table></div>' : '<div class="empty">No worktree observations were included.</div>',
    '<div class="section-heading"><h3>Findings &amp; next steps</h3><span class="count">' + findings.length + ' findings</span></div>',
    findings.length ? '<div class="findings">' + findings.map(findingHtml).join('') + '</div>' :
      '<div class="empty">' + (status === 'aligned' ? 'No inconsistencies were reported by these checks.' : 'No detailed findings were included. Incomplete observations remain unverified.') + '</div>',
    '</article>',
  ].join('\n');
}

export function renderHtml(report) {
  const projects = list(report?.projects);
  const status = displayStatus(report);
  const counts = { aligned: 0, drift: 0, unknown: 0 };
  for (const project of projects) counts[projectStatus(project)]++;
  const incomplete = report?.mode !== 'online' || projects.length === 0 || projects.some(incompleteProject);
  return [
    '<!doctype html>',
    '<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">',
    '<meta http-equiv="Content-Security-Policy" content="default-src &#39;none&#39;; style-src &#39;unsafe-inline&#39;; base-uri &#39;none&#39;; form-action &#39;none&#39;">',
    '<title>Zippo · Release verification</title><style>' + CSS + '</style></head><body><main>',
    report?.demo === true ? '<aside class="demo"><strong>Synthetic demonstration</strong><p>These are example observations, not a check of a real project or deployment.</p></aside>' : '',
    '<header class="hero"><div class="eyebrow">Zippo / Release verification</div><h1>' + html(STATUS_TEXT[status]) +
      '</h1><p class="sub">' + html(STATUS_HELP[status]) + '</p><div class="hero-meta"><span>Checked <strong>' +
      html(dateLabel(report?.generatedAt)) + '</strong></span><span>Mode <strong>' +
      (report?.mode === 'online' ? 'Online observations' : 'Offline observations') + '</strong></span></div></header>',
    incomplete ? '<aside class="notice"><strong>Incomplete evidence needs attention</strong><p>Saved, cached, unavailable or missing observations cannot establish current agreement across all required surfaces.</p></aside>' : '',
    '<section class="summary" aria-label="Project summary">' +
      [[projects.length, 'Projects'], [counts.aligned, 'Aligned'], [counts.drift, 'With drift'], [counts.unknown, 'Incomplete evidence']].map(
        ([value, label]) => '<div class="stat"><b>' + value + '</b><span>' + html(label) + '</span></div>').join('') + '</section>',
    projects.length ? projects.map(projectHtml).join('\n') : '<section class="empty">No projects were included. There is no release evidence to assess.</section>',
    '<footer class="foot"><strong>What this report establishes</strong><p>' + html(EVIDENCE_DISCLAIMER) + '</p></footer>',
    '</main></body></html>',
  ].join('\n');
}
