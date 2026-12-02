import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {audit} from '../src/audit.mjs';
import {normalizeConfig} from '../src/config.mjs';
import {redactReport,renderHtml} from '../src/report.mjs';

const execute=promisify(execFile);
const argv=process.argv.slice(2);
if(argv.length && (argv.length!==2 || argv[0]!=='--output-dir')) {
  console.error('Usage: node examples/demo.mjs [--output-dir directory]');
  process.exitCode=1;
} else {
  const output=path.resolve(argv[1]||process.cwd());
  let temporary,server;
  try {
    temporary=await fs.mkdtemp(path.join(os.tmpdir(),'zippo-demo-'));
    const project=path.join(temporary,'project');
    const remote=path.join(temporary,'remote.git');
    const external=path.join(temporary,'project-side-work');
    const emptyConfig=path.join(temporary,'empty-git-config');
    const hooks=path.join(temporary,'empty-hooks');
    await fs.writeFile(emptyConfig,'');
    await fs.mkdir(hooks);
    const inheritedEnvironment={...process.env};
    // An invoking shell's Git variables must not redirect fixture operations.
    for(const key of Object.keys(inheritedEnvironment))if(key.startsWith('GIT_'))delete inheritedEnvironment[key];
    const env={...inheritedEnvironment,GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:emptyConfig,GIT_TERMINAL_PROMPT:'0',
      GIT_AUTHOR_NAME:'Zippo Demo',GIT_AUTHOR_EMAIL:'demo@example.invalid',GIT_COMMITTER_NAME:'Zippo Demo',GIT_COMMITTER_EMAIL:'demo@example.invalid'};
    const git=async(cwd,...args)=>(await execute('git',['-c',`core.hooksPath=${hooks}`,'-c','commit.gpgsign=false','-c','tag.gpgsign=false',...args],{cwd,env,timeout:10000,maxBuffer:1024*1024})).stdout.trim();
    await git(temporary,'init','--bare','--initial-branch=main',remote);
    await git(temporary,'init','--initial-branch=main',project);
    await fs.writeFile(path.join(project,'.gitignore'),'.zippo/\nignored-notes/\n');
    await fs.writeFile(path.join(project,'app.txt'),'Synthetic version one\n');
    await git(project,'add','.');
    await git(project,'commit','-m','Synthetic initial release');
    const oldCommit=await git(project,'rev-parse','HEAD');
    await fs.writeFile(path.join(project,'app.txt'),'Synthetic version two\n');
    await git(project,'add','app.txt');
    await git(project,'commit','-m','Synthetic next release');
    const currentCommit=await git(project,'rev-parse','HEAD');
    await git(project,'remote','add','origin',remote);
    await git(project,'push','-u','origin','main');
    await git(project,'worktree','add','-b','work-in-progress',external);
    await fs.writeFile(path.join(external,'draft.txt'),'Synthetic untracked work to preserve\n');
    await fs.mkdir(path.join(external,'ignored-notes'));
    await fs.writeFile(path.join(external,'ignored-notes','local-note.txt'),'Synthetic ignored work to preserve\n');
    const builtAt=new Date().toISOString();
    server=http.createServer((request,response)=>{
      if(!['/web','/server'].includes(request.url)) {response.writeHead(404).end();return;}
      const current=request.url==='/web';
      const body=JSON.stringify({schemaVersion:1,project:'demo',commit:current?currentCommit:oldCommit,sourceDirty:false,builtAt,version:current?'2.0.0-demo':'1.0.0-demo'});
      response.writeHead(200,{'Content-Type':'application/json','Cache-Control':'no-store','Content-Length':Buffer.byteLength(body)});
      response.end(body);
    });
    await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
    const address=server.address();
    const config=normalizeConfig({schemaVersion:1,projects:[{id:'demo',root:project,remote:'origin',branch:'main',worktreeRoot:'.zippo/worktrees',surfaces:[
      {name:'Website',role:'web',url:`http://127.0.0.1:${address.port}/web`},
      {name:'API server',role:'server',url:`http://127.0.0.1:${address.port}/server`}
    ]}]},temporary);
    const report=await audit(config,{online:true,timeoutMs:5000});
    report.demo=true;
    const sanitized=redactReport(report);
    await fs.mkdir(output,{recursive:true});
    await fs.writeFile(path.join(output,'zippo-demo.json'),JSON.stringify(sanitized,null,2)+'\n');
    await fs.writeFile(path.join(output,'zippo-demo.html'),renderHtml(sanitized));
    const codes=new Set(report.projects.flatMap(p=>p.findings.map(f=>f.code)));
    if(report.status!=='drift'||!codes.has('RUNTIME_NOT_TARGET')||!codes.has('WORKTREE_OUTSIDE_POLICY'))throw new Error('The synthetic demo did not detect its intentional release and containment mismatches');
    console.log('Synthetic demonstration complete: stale server, external worktree, preserved local work.');
    console.log('Wrote zippo-demo.html and zippo-demo.json in the selected output directory.');
  } catch(error) {
    console.error(`Demo failed: ${String(error.message).replace(/[\u0000-\u001f\u007f-\u009f]/g,' ')}`);
    process.exitCode=1;
  } finally {
    if(server?.listening){server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}
    if(temporary)await fs.rm(temporary,{recursive:true,force:true});
  }
}
