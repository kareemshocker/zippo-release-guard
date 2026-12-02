import fs from 'node:fs/promises';
import path from 'node:path';

export const COMMIT = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i;
export const DIGEST = /^[a-f0-9]{64}$/i;
const object = value => value && typeof value === 'object' && !Array.isArray(value);
const fail = message => { throw new Error(`Invalid configuration: ${message}`); };
const text = (value, field) => {
  if (typeof value !== 'string' || !value.trim() || /[\u0000-\u001f\u007f-\u009f]/.test(value)) fail(`${field} must be nonempty text without control characters`);
  return value;
};

export async function loadConfig(file) {
  const absolute = path.resolve(file);
  const bytes = await fs.readFile(absolute);
  if (bytes.length > 1_048_576) fail('file exceeds 1 MiB');
  return normalizeConfig(JSON.parse(bytes.toString('utf8')), path.dirname(absolute));
}

export function normalizeConfig(input, base = process.cwd()) {
  if (!object(input) || input.schemaVersion !== 1) fail('schemaVersion must be 1');
  if (!Array.isArray(input.projects) || input.projects.length < 1 || input.projects.length > 50) fail('provide 1–50 projects');
  const ids = new Set();
  const projects = input.projects.map(project => {
    if (!object(project)) fail('each project must be an object');
    const id = text(project.id, 'project id');
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/.test(id) || ids.has(id)) fail('project ids must be unique short names using letters, digits, dots, hyphens or underscores');
    ids.add(id);
    const root = path.resolve(base, text(project.root, `${id}.root`));
    const remote = text(project.remote, `${id}.remote`);
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(remote)) fail(`${id}.remote must be a configured remote name, not a URL or option`);
    const branch = text(project.branch, `${id}.branch`);
    if (branch.startsWith('-') || branch.startsWith('refs/') || branch.includes('..') || /[ ~^:?*\[\\]/.test(branch)) fail(`${id}.branch must be a branch name`);
    if (project.expectedCommit !== undefined && !COMMIT.test(project.expectedCommit)) fail(`${id}.expectedCommit must be a full commit hash`);
    if (!Array.isArray(project.surfaces) || project.surfaces.length < 1 || project.surfaces.length > 20) fail(`${id} needs 1–20 runtime surfaces`);
    const names = new Set(), sources = new Set();
    const surfaces = project.surfaces.map(surface => {
      if (!object(surface)) fail(`${id}: invalid surface`);
      const name = text(surface.name, 'surface name');
      if (names.has(name)) fail(`${id}: duplicate surface name`);
      names.add(name);
      const role = surface.role === undefined ? name : text(surface.role, 'surface role');
      if (Boolean(surface.url) === Boolean(surface.file)) fail(`${id}/${name} needs exactly one url or file`);
      let url, file;
      if (surface.url) {
        const parsed = new URL(text(surface.url, 'surface URL'));
        const loopback = ['127.0.0.1', '[::1]', 'localhost'].includes(parsed.hostname);
        if (parsed.username || parsed.password || parsed.hash) fail('surface URLs must not include credentials or fragments');
        if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && (loopback || surface.allowInsecureHttp === true))) fail('use HTTPS; local HTTP fixtures are allowed, other HTTP needs allowInsecureHttp:true');
        url = parsed.href;
      } else file = path.resolve(base, text(surface.file, 'surface file'));
      const source = url || file;
      if (sources.has(source)) fail(`${id}: each surface needs a distinct evidence source`);
      sources.add(source);
      const maxCacheAgeSeconds = surface.maxCacheAgeSeconds ?? 60;
      if (!Number.isFinite(maxCacheAgeSeconds) || maxCacheAgeSeconds < 0 || maxCacheAgeSeconds > 86400) fail('maxCacheAgeSeconds must be 0–86400');
      if (surface.expectedArtifactSha256 !== undefined && !DIGEST.test(surface.expectedArtifactSha256)) fail('expectedArtifactSha256 must be 64 hexadecimal characters');
      return {name, role, ...(url ? {url} : {file}), maxCacheAgeSeconds, expectedArtifactSha256:surface.expectedArtifactSha256?.toLowerCase()};
    });
    return {id,root,remote,branch,worktreeRoot:path.resolve(root,project.worktreeRoot ?? '.zippo/worktrees'),expectedCommit:project.expectedCommit?.toLowerCase(),surfaces};
  });
  return {schemaVersion:1,projects};
}
