import fs from 'node:fs/promises';
import path from 'node:path';
import {inspectGit} from './git.mjs';
import {observeSurface} from './runtime.mjs';

export function verdict(findings) {
  return findings.some(f=>f.severity==='error')?'drift':findings.some(f=>f.severity==='unknown')?'unknown':'aligned';
}
async function mapConcurrent(items,limit,fn) {
  const values=new Array(items.length);let next=0;
  await Promise.all(Array.from({length:Math.min(limit,items.length)},async()=>{
    while(next<items.length){const index=next++;values[index]=await fn(items[index],index);}
  }));
  return values;
}
export function reconcile(project,local,surfaces,{online=false}={}) {
  const findings=[...(local.findings||[])];
  const add=(code,severity,message,action)=>findings.push({code,severity,message,...(action?{action}:{})});
  const remote=local.remote||{status:'error'};
  const expectedCommit=project.expectedCommit||remote.sha||null;
  if(local.status!=='ok') add('LOCAL_UNAVAILABLE','unknown','The local repository could not be inspected.','Check the configured repository root and Git access.');
  if(remote.status!=='observed') add('REMOTE_NOT_OBSERVED','unknown','The remote branch has not been observed during this check.','Run check with --online when the remote is accessible.');
  if(!expectedCommit) add('TARGET_UNKNOWN','unknown','No release commit can be established.','Check the configured remote and branch, or pin expectedCommit.');
  if(expectedCommit && remote.status==='observed' && remote.sha!==expectedCommit) add('REMOTE_NOT_TARGET','error','The remote branch differs from the pinned release commit.','Review the intended release; refresh the configuration only after checking the branch.');
  if(expectedCommit && local.head && local.head!==expectedCommit) add('LOCAL_NOT_TARGET','error','The selected local checkout differs from the intended release.','Inspect local and remote commits before synchronizing the checkout.');
  if((local.dirty?.tracked||0)+(local.dirty?.untracked||0)>0) add('LOCAL_DIRTY','error','The selected release checkout has tracked changes or untracked files.','Preserve and review this work before creating a clean release build.');
  if(local.dirty?.ignored) add('IGNORED_DATA_PRESENT','warning','Ignored files exist in the selected checkout.','Retain ignored files when planning cleanup; ignored does not mean disposable.');
  for(const worktree of local.worktrees||[]) {
    if((worktree.dirty?.tracked||0)+(worktree.dirty?.untracked||0)+(worktree.dirty?.ignored||0)>0) add('WORKTREE_DATA_PRESENT','warning','A linked worktree contains work or ignored data to preserve.','Review that worktree independently; it need not match the release commit.');
  }
  if(!surfaces.length) add('RUNTIME_NOT_OBSERVED','unknown','No runtime surfaces were inspected.');
  for(const surface of surfaces) {
    if(surface.status==='file') add('SAVED_EVIDENCE_ONLY','unknown',`${surface.name}: a saved manifest is not a live runtime observation.`,'Use a build identity endpoint served by the running application.');
    else if(surface.status!=='observed') add('RUNTIME_NOT_OBSERVED','unknown',`${surface.name}: runtime identity is unavailable.`,'Check the configured version endpoint and rerun online.');
    if(surface.commit && expectedCommit && surface.commit!==expectedCommit) add('RUNTIME_NOT_TARGET','error',`${surface.name}: the reported commit differs from the release.`,'Redeploy the reviewed release artifact, then check the running endpoint again.');
    if(surface.sourceDirty===true) add('RUNTIME_DIRTY_SOURCE','error',`${surface.name}: the build reports uncommitted source changes.`,'Rebuild from a reviewed clean checkout.');
    if(surface.expectedArtifactSha256 && surface.artifactSha256!==surface.expectedArtifactSha256) add('ARTIFACT_NOT_TARGET','error',`${surface.name}: the reported artifact digest differs from the expected digest.`,'Compare the deployed artifact with the reviewed build.');
  }
  if(!online && !findings.some(f=>f.code==='REMOTE_NOT_OBSERVED')) add('OFFLINE_EVIDENCE','unknown','Offline checks cannot establish live alignment.');
  return {id:project.id,status:verdict(findings),expectedCommit,local,remote,surfaces,findings};
}
export async function audit(config,options={}) {
  const projects=await mapConcurrent(config.projects,4,async project=>{
    const [local,surfaces]=await Promise.all([inspectGit(project,options),mapConcurrent(project.surfaces,4,s=>observeSurface(s,project.id,options))]);
    return reconcile(project,local,surfaces,options);
  });
  const roots=await Promise.all(config.projects.map(p=>fs.realpath(p.root).catch(()=>path.resolve(p.root))));
  for(let i=0;i<roots.length;i++) for(let j=i+1;j<roots.length;j++) {
    const rel=path.relative(roots[i],roots[j]),rev=path.relative(roots[j],roots[i]);
    const inside=value=>value===''||(!value.startsWith(`..${path.sep}`)&&value!=='..'&&!path.isAbsolute(value));
    if(inside(rel)||inside(rev)) for(const index of [i,j]) {
      projects[index].findings.push({code:'PROJECT_ROOT_OVERLAP',severity:'error',message:'Configured project roots overlap or resolve to the same repository directory.',action:'Declare independent canonical project roots. Manage intentional submodules within their parent policy.'});
      projects[index].status=verdict(projects[index].findings);
    }
  }
  return {schemaVersion:1,tool:'zippo-release-guard',generatedAt:new Date().toISOString(),mode:options.online?'online':'offline',status:verdict(projects.flatMap(p=>p.findings)),evidence:'Commit alignment from Git and application-reported metadata; not a signed attestation or a functional test.',projects};
}
