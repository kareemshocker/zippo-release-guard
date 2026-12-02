#!/usr/bin/env node
import fs from 'node:fs/promises';
import {createReadStream} from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {loadConfig} from '../src/config.mjs';
import {audit} from '../src/audit.mjs';
import {inspectGit} from '../src/git.mjs';
import {renderText,renderHtml,redactReport} from '../src/report.mjs';

const HELP=`Zippo Release Guard 0.1.0

  zippo check --config zippo.json [--online] [--json | --html report.html]
              [--project id] [--details] [--record receipts.jsonl] [--request-id ref]
  zippo manifest --config zippo.json --project id --output release.json
                 [--version name] [--artifact build-file] [--allow-dirty]
  zippo receipts receipts.jsonl [--json] [--details]

check is read-only unless --html or --record explicitly requests an output file.
--online observes the remote branch and configured HTTP endpoints. It never fetches,
pulls, commits, merges, switches, cleans or deletes Git state. Offline is the default.
Reports hide local paths, URLs and branch names unless --details is explicitly set.
Manifest output belongs in your build artifact, served by the running application.
Receipts are historical records with integrity checks, not signed attestations.

check exit codes: 0 aligned; 2 drift or policy violation; 3 incomplete evidence;
1 invalid input or command failure. --timeout accepts 100–30000 milliseconds.
`;
const clean=value=>String(value).replace(/[\u0000-\u001f\u007f-\u009f]/g,c=>`\\u${c.charCodeAt(0).toString(16).padStart(4,'0')}`);

function parse(argv) {
  const flags={},pos=[];
  const bool=new Set(['online','json','details','allow-dirty','help']);
  const valued=new Set(['config','project','html','record','request-id','output','version','artifact','timeout']);
  for(let i=0;i<argv.length;i++) {
    const arg=argv[i];
    if(arg==='--'){pos.push(...argv.slice(i+1));break;}
    if(!arg.startsWith('--')){pos.push(arg);continue;}
    const key=arg.slice(2);
    if(Object.hasOwn(flags,key))throw new Error(`Duplicate option --${key}`);
    if(bool.has(key))flags[key]=true;
    else if(valued.has(key)&&argv[i+1]&&!argv[i+1].startsWith('--'))flags[key]=argv[++i];
    else throw new Error(`Unknown option or missing value: ${arg}`);
  }
  return {flags,pos};
}
async function outputFile(file,contents){const resolved=path.resolve(file);await fs.mkdir(path.dirname(resolved),{recursive:true});await fs.writeFile(resolved,contents,{mode:0o600});}
async function main() {
  const {flags,pos}=parse(process.argv.slice(2));
  if(flags.help||!pos.length){console.log(HELP);return;}
  const [command,...args]=pos;
  const allowed={check:['config','project','online','json','html','details','record','request-id','timeout'],manifest:['config','project','output','version','artifact','allow-dirty','timeout'],receipts:['json','details']}[command];
  if(!allowed)throw new Error('Unknown command. Use --help.');
  for(const key of Object.keys(flags))if(!allowed.includes(key))throw new Error(`--${key} is not supported by ${command}`);
  if(command==='receipts'){
    if(args.length!==1)throw new Error('Give one receipt file');
    const {readReceipts}=await import('../src/receipts.mjs');
    const result=readReceipts(args[0]);
    if(flags.json){
      const display=flags.details?result:{
        view:'redacted',
        integrity:'Stored receipt digests were verified before redaction. storedSha256 identifies the original record, not this display projection.',
        receipts:result.receipts.map(receipt=>({receiptId:receipt.receiptId,recordedAt:receipt.recordedAt,storedSha256:receipt.sha256,report:redactReport(receipt.report)})),
        invalid:result.invalid
      };
      console.log(JSON.stringify(display,null,2));
    }
    else{
      for(const receipt of result.receipts)console.log(`${clean(receipt.receiptId)} ${clean(receipt.recordedAt)} ${clean(receipt.report.status)} (historical)`);
      for(const invalid of result.invalid)console.error(`Line ${invalid.line}: ${clean(invalid.error)}`);
    }
    process.exitCode=result.invalid.length?2:0;return;
  }
  if(args.length)throw new Error('Unexpected positional arguments');
  if(!flags.config)throw new Error('--config is required; remote and branch are always explicit');
  const timeoutMs=flags.timeout===undefined?5000:Number(flags.timeout);
  if(!Number.isInteger(timeoutMs)||timeoutMs<100||timeoutMs>30000)throw new Error('--timeout must be 100–30000 milliseconds');
  const config=await loadConfig(flags.config);
  if(flags.project){config.projects=config.projects.filter(p=>p.id===flags.project);if(!config.projects.length)throw new Error('Unknown project id');}
  if(command==='manifest'){
    if(!flags.project||!flags.output)throw new Error('manifest needs --project and --output');
    const project=config.projects[0];
    const local=await inspectGit(project,{timeoutMs});
    if(local.status!=='ok'||!local.head||!Number.isFinite(local.dirty?.tracked)||!Number.isFinite(local.dirty?.untracked))throw new Error('Could not establish the canonical local repository identity and working-tree state');
    const sourceDirty=Boolean(local.dirty?.tracked||local.dirty?.untracked||local.operation);
    if(sourceDirty&&!flags['allow-dirty'])throw new Error('The source checkout has uncommitted work; preserve it and build from a clean checkout, or explicitly label a development build with --allow-dirty');
    const manifest={schemaVersion:1,project:project.id,commit:local.head,sourceDirty,builtAt:new Date().toISOString()};
    if(flags.version){if(flags.version.length>128)throw new Error('Version must be at most 128 characters');manifest.version=flags.version;}
    if(flags.artifact){
      const artifact=path.resolve(flags.artifact);
      if(!(await fs.stat(artifact)).isFile())throw new Error('--artifact must be a regular build file');
      const hash=createHash('sha256');for await(const chunk of createReadStream(artifact))hash.update(chunk);
      manifest.artifactSha256=hash.digest('hex');
    }
    await outputFile(flags.output,JSON.stringify(manifest,null,2)+'\n');
    console.log(`Wrote build identity for ${clean(project.id)} at ${local.head}. Serve it from the running artifact.`);return;
  }
  if(flags.json&&flags.html)throw new Error('Choose --json or --html');
  if(flags['request-id']&&!flags.record)throw new Error('--request-id needs --record');
  const raw=await audit(config,{online:Boolean(flags.online),timeoutMs});
  const report=flags.details?raw:redactReport(raw);
  if(flags.record){
    const {recordReceipt}=await import('../src/receipts.mjs');
    const receipt=recordReceipt(flags.record,report,{requestId:flags['request-id']});
    console.error(`Recorded receipt ${receipt.receiptId} (${receipt.sha256})`);
  }
  if(flags.html){await outputFile(flags.html,renderHtml(report));console.log(`Wrote ${report.status} report.`);}
  else console.log(flags.json?JSON.stringify(report,null,2):renderText(report));
  process.exitCode=raw.status==='aligned'?0:raw.status==='drift'?2:3;
}
main().catch(error=>{console.error(`Zippo: ${clean(error.message)}`);process.exitCode=1;});
