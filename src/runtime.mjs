import fs from 'node:fs/promises';
import {constants} from 'node:fs';
import {COMMIT,DIGEST} from './config.mjs';

const MAX_BODY = 65_536;
export function validateManifest(value, project) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || value.schemaVersion !== 1) throw new Error('Expected a schemaVersion 1 release manifest');
  if (value.project !== project) throw new Error('Manifest project does not match the configured project');
  if (typeof value.commit !== 'string' || !COMMIT.test(value.commit)) throw new Error('Manifest needs a full commit hash');
  if (typeof value.sourceDirty !== 'boolean') throw new Error('Manifest must declare sourceDirty as true or false');
  if (typeof value.builtAt !== 'string' || !Number.isFinite(Date.parse(value.builtAt))) throw new Error('Manifest needs a valid builtAt timestamp');
  if (Date.parse(value.builtAt) > Date.now() + 300_000) throw new Error('Manifest build timestamp is in the future');
  if (value.artifactSha256 !== undefined && !DIGEST.test(value.artifactSha256)) throw new Error('Invalid artifactSha256');
  if (value.version !== undefined && (typeof value.version !== 'string' || value.version.length > 128)) throw new Error('Invalid version');
  return {schemaVersion:1,project,commit:value.commit.toLowerCase(),sourceDirty:value.sourceDirty,builtAt:value.builtAt,...(value.version !== undefined?{version:value.version}:{}),...(value.artifactSha256?{artifactSha256:value.artifactSha256.toLowerCase()}: {})};
}

export async function observeSurface(surface, project, {online=false,timeoutMs=5000}={}) {
  const base = {name:surface.name,role:surface.role,observedAt:new Date().toISOString(),source:surface.url||surface.file};
  if (surface.url && !online) return {...base,status:'skipped',error:'Online observation was not requested',code:'RUNTIME_NOT_OBSERVED'};
  try {
    let bytes;
    if (surface.file) {
      const handle = await fs.open(surface.file,constants.O_RDONLY | constants.O_NONBLOCK);
      try {
        const stat = await handle.stat();
        if (!stat.isFile()) throw new Error('Saved manifest must be a regular file');
        if (stat.size > MAX_BODY) throw new Error('Manifest exceeds 64 KiB');
        const buffer = Buffer.alloc(MAX_BODY + 1);
        let size = 0;
        while (size < buffer.length) {
          const {bytesRead} = await handle.read(buffer,size,buffer.length-size,null);
          if (!bytesRead) break;
          size += bytesRead;
        }
        bytes = buffer.subarray(0,size);
      } finally {await handle.close();}
    } else {
      const response = await fetch(surface.url,{signal:AbortSignal.timeout(timeoutMs),redirect:'error',cache:'no-store',headers:{Accept:'application/json','Cache-Control':'no-cache'}});
      if (!response.ok) {await response.body?.cancel(); throw new Error(`Version endpoint returned HTTP ${response.status}`);}
      const age = response.headers.get('age');
      if (age !== null && (!/^\d+$/.test(age) || Number(age) > surface.maxCacheAgeSeconds)) {await response.body?.cancel(); throw new Error('Version endpoint response is cached beyond the permitted age');}
      if (Number(response.headers.get('content-length')) > MAX_BODY) {await response.body?.cancel();throw new Error('Manifest exceeds 64 KiB');}
      const reader = response.body?.getReader();
      if (!reader) throw new Error('Empty version response');
      const chunks=[]; let size=0;
      try {
        while (true) {
          const {done,value}=await reader.read(); if(done) break;
          size += value.byteLength;
          if(size>MAX_BODY) {await reader.cancel();throw new Error('Manifest exceeds 64 KiB');}
          chunks.push(Buffer.from(value));
        }
      } finally {reader.releaseLock();}
      bytes=Buffer.concat(chunks);
    }
    if(bytes.length>MAX_BODY) throw new Error('Manifest exceeds 64 KiB');
    const manifest=validateManifest(JSON.parse(bytes.toString('utf8')),project);
    return {...base,status:surface.file?'file':'observed',...manifest,expectedArtifactSha256:surface.expectedArtifactSha256,evidence:'application-reported, not cryptographically attested'};
  } catch(error) {return {...base,status:'error',code:'RUNTIME_UNAVAILABLE',error:error.message};}
}
