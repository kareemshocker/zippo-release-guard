import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {fileURLToPath} from 'node:url';
import {normalizeConfig} from '../src/config.mjs';
import {observeSurface,validateManifest} from '../src/runtime.mjs';
import {reconcile} from '../src/audit.mjs';
import {recordReceipt,readReceipts} from '../src/receipts.mjs';

const exec=promisify(execFile), A='a'.repeat(40), B='b'.repeat(40);
const baseConfig=()=>({schemaVersion:1,projects:[{id:'demo',root:'.',remote:'origin',branch:'main',surfaces:[{name:'web',url:'https://example.com/release.json'},{name:'server',url:'https://api.example.com/release.json'}]}]});
const manifest=(changes={})=>({schemaVersion:1,project:'demo',commit:A,sourceDirty:false,builtAt:new Date().toISOString(),...changes});
const local=(changes={})=>({status:'ok',head:A,branch:'main',dirty:{tracked:0,untracked:0,ignored:0},worktrees:[],remote:{status:'observed',sha:A},findings:[],...changes});
const surfaces=()=>['web','server'].map(name=>({name,role:name,status:'observed',...manifest()}));

test('config requires explicit roots, remotes, branches and distinct runtime evidence',()=>{
  const config=normalizeConfig(baseConfig(),'/tmp/work');
  assert.equal(config.projects[0].root,path.resolve('/tmp/work'));
  assert.equal(config.projects[0].worktreeRoot,path.resolve('/tmp/work/.zippo/worktrees'));
  for(const field of ['remote','branch']){const x=baseConfig();delete x.projects[0][field];assert.throws(()=>normalizeConfig(x));}
  const bad=baseConfig();bad.projects[0].remote='--upload-pack=bad';assert.throws(()=>normalizeConfig(bad));
  const dup=baseConfig();dup.projects[0].surfaces[1].url=dup.projects[0].surfaces[0].url;assert.throws(()=>normalizeConfig(dup),/distinct/);
  const credential=baseConfig();credential.projects[0].surfaces[0].url='https://person:secret@example.com/version';assert.throws(()=>normalizeConfig(credential),/credentials/);
  const insecure=baseConfig();insecure.projects[0].surfaces[0].url='http://example.com/version';assert.throws(()=>normalizeConfig(insecure),/HTTPS/);
  const empty=baseConfig();empty.projects[0].surfaces=[];assert.throws(()=>normalizeConfig(empty));
});

test('aligned requires fresh remote plus every live surface and a clean release checkout',()=>{
  const project=normalizeConfig(baseConfig()).projects[0];
  assert.equal(reconcile(project,local(),surfaces(),{online:true}).status,'aligned');
  assert.equal(reconcile(project,local({remote:{status:'cached',sha:A}}),surfaces(),{}).status,'unknown');
  assert.equal(reconcile(project,local(),[{...surfaces()[0],status:'file'}],{online:true}).status,'unknown');
  assert.equal(reconcile(project,local(),[],{online:true}).status,'unknown');
  assert.equal(reconcile(project,local({dirty:{tracked:0,untracked:1,ignored:0}}),surfaces(),{online:true}).status,'drift');
  assert.equal(reconcile(project,local(),[{...surfaces()[0],commit:B}],{online:true}).status,'drift');
  assert.equal(reconcile(project,local({head:B}),surfaces(),{online:true}).status,'drift');
  assert.equal(reconcile({...project,expectedCommit:B},local(),surfaces(),{online:true}).status,'drift');
  assert.equal(reconcile(project,local(),[{...surfaces()[0],sourceDirty:true}],{online:true}).status,'drift');
});

test('feature-worktree differences and ignored data remain separate preservation evidence',()=>{
  const project=normalizeConfig(baseConfig()).projects[0];
  const result=reconcile(project,local({dirty:{tracked:0,untracked:0,ignored:1},worktrees:[{head:B,ahead:1,behind:0,insidePolicy:true,dirty:{tracked:1,untracked:1,ignored:1}}]}),surfaces(),{online:true});
  assert.equal(result.status,'aligned');
  assert(result.findings.some(f=>f.code==='WORKTREE_DATA_PRESENT'&&f.severity==='warning'));
  assert(result.findings.some(f=>f.code==='IGNORED_DATA_PRESENT'));
  assert.equal(reconcile(project,local({findings:[{code:'WORKTREE_OUTSIDE_POLICY',severity:'error',message:'outside'}]}),surfaces(),{online:true}).status,'drift');
});

test('manifest validation does not confuse a healthy response with release identity',()=>{
  assert.equal(validateManifest(manifest(),'demo').commit,A);
  for(const value of [{ok:true},manifest({project:'different'}),manifest({commit:'abc123'}),manifest({sourceDirty:undefined}),manifest({builtAt:'not a time'}),manifest({builtAt:'2099-01-01T00:00:00Z'})])assert.throws(()=>validateManifest(value,'demo'));
});

test('HTTP observation handles live identity, errors, stale cache, oversized data and timeouts',async t=>{
  let visits=0;
  const server=http.createServer((req,res)=>{
    visits++;
    if(req.url==='/slow')return;
    if(req.url==='/redirect'){res.writeHead(302,{Location:'/ok'});res.end();return;}
    if(req.url==='/404'){res.writeHead(404);res.end();return;}
    if(req.url==='/html'){res.end('<h1>Healthy site</h1>');return;}
    if(req.url==='/large'){res.end('x'.repeat(70_000));return;}
    if(req.url==='/stale')res.setHeader('Age','100');
    res.setHeader('Content-Type','application/json');res.end(JSON.stringify(manifest(req.url==='/wrong'?{project:'other'}:{})));
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>{server.closeAllConnections();server.close();});
  const url=`http://127.0.0.1:${server.address().port}`;
  const input=route=>({name:'web',role:'web',url:url+route,maxCacheAgeSeconds:60});
  assert.equal((await observeSurface(input('/ok'),'demo')).status,'skipped');assert.equal(visits,0);
  assert.equal((await observeSurface(input('/ok'),'demo',{online:true})).status,'observed');
  for(const route of ['/404','/html','/large','/stale','/wrong','/redirect','/slow']){
    const result=await observeSurface(input(route),'demo',{online:true,timeoutMs:100});
    assert.equal(result.status,'error',route);assert.equal(result.commit,undefined,route);
  }
});

test('saved manifests are preserved as file evidence, never relabeled live',async t=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'zippo-runtime-'));t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const file=path.join(root,'release.json');await fs.writeFile(file,JSON.stringify(manifest()));
  const result=await observeSurface({name:'server',role:'server',file},'demo',{online:true});
  assert.equal(result.status,'file');assert.equal(result.commit,A);
  await fs.writeFile(file,'x'.repeat(65_537));
  assert.equal((await observeSurface({name:'server',file},'demo')).status,'error');
  assert.equal((await observeSurface({name:'server',file:root},'demo')).status,'error');
  if(process.platform!=='win32'){
    const device=await observeSurface({name:'server',file:'/dev/zero'},'demo');
    assert.equal(device.status,'error');assert.match(device.error,/regular file/);
    const fifo=path.join(root,'pipe');await exec('mkfifo',[fifo]);
    const pipe=await observeSurface({name:'server',file:fifo},'demo');
    assert.equal(pipe.status,'error');assert.match(pipe.error,/regular file/);
  }
});

test('receipt history preserves snapshots, detects changed contents and coordinates independent writers',async t=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'zippo-receipts-'));t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const file=path.join(root,'receipts.jsonl'), report={schemaVersion:1,status:'unknown',generatedAt:new Date().toISOString(),projects:[]};
  const one=recordReceipt(file,report,{requestId:'issue-12'});
  assert.equal(readReceipts(file).receipts[0].receiptId,one.receiptId);
  assert.deepEqual(readReceipts(file).receipts[0].report,report);
  const module=new URL('../src/receipts.mjs',import.meta.url).href;
  const script=`import {recordReceipt} from ${JSON.stringify(module)};recordReceipt(process.argv[1],{status:'unknown',projects:[]});`;
  await Promise.all(Array.from({length:8},()=>exec(process.execPath,['--input-type=module','-e',script,file])));
  const result=readReceipts(file);assert.equal(result.receipts.length,9);assert.equal(result.invalid.length,0);assert.equal(new Set(result.receipts.map(r=>r.receiptId)).size,9);
  const raw=await fs.readFile(file,'utf8');await fs.writeFile(file,raw.replace('issue-12','issue-99'));
  assert.equal(readReceipts(file).invalid.length,1);
});

test('CLI explains offline behavior and rejects ambiguous or unsupported arguments',async()=>{
  const bin=fileURLToPath(new URL('../bin/zippo.mjs',import.meta.url));
  const help=await exec(process.execPath,[bin,'--help']);assert.match(help.stdout,/Offline is the default/);
  for(const args of [['check'],['check','--unknown'],['manifest','--json'],['receipts']])await assert.rejects(exec(process.execPath,[bin,...args]),error=>error.code===1);
});

test('receipt JSON hides private detail by default and identifies the original digest separately',async t=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'zippo-receipt-cli-'));t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const file=path.join(root,'receipts.jsonl'),bin=fileURLToPath(new URL('../bin/zippo.mjs',import.meta.url));
  const receipt=recordReceipt(file,{schemaVersion:1,status:'unknown',mode:'offline',projects:[{id:'demo',status:'unknown',local:{root:'/private/secret-work',branch:'private-customer-branch',dirty:{tracked:0,untracked:0,ignored:0}},surfaces:[{name:'private-service',role:'web',source:'https://private.example.com/token',status:'error'}],findings:[]}]},{requestId:'private-client-12'});
  const normal=await exec(process.execPath,[bin,'receipts',file,'--json']);
  for(const privateValue of ['/private/secret-work','private-customer-branch','private.example.com','private-client-12'])assert(!normal.stdout.includes(privateValue));
  const output=JSON.parse(normal.stdout);
  assert.equal(output.view,'redacted');assert.equal(output.receipts[0].storedSha256,receipt.sha256);
  assert.equal(output.receipts[0].sha256,undefined);assert.match(output.integrity,/not this display projection/);
  const detail=await exec(process.execPath,[bin,'receipts',file,'--json','--details']);
  assert.match(detail.stdout,/private-customer-branch/);assert.match(detail.stdout,/private-client-12/);
});
