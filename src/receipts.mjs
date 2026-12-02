import fs from 'node:fs';
import path from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';

const hash=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
export function recordReceipt(filename,report,{requestId}={}) {
  const file=path.resolve(filename);
  fs.mkdirSync(path.dirname(file),{recursive:true,mode:0o700});
  const body={schemaVersion:1,receiptId:randomUUID(),recordedAt:new Date().toISOString(),...(requestId?{requestId}:{}),report};
  const receipt={...body,sha256:hash(body)};
  const line=JSON.stringify(receipt)+'\n';
  if(Buffer.byteLength(line)>4_194_304) throw new Error('Receipt exceeds 4 MiB');
  const db=new DatabaseSync(`${file}.lock.sqlite`);
  try {
    db.exec('PRAGMA busy_timeout=5000; BEGIN IMMEDIATE;');
    let separator='';
    try {
      const read=fs.openSync(file,'r');
      try {const size=fs.fstatSync(read).size; if(size){const last=Buffer.alloc(1);fs.readSync(read,last,0,1,size-1);if(last[0]!==10)separator='\n';}}
      finally{fs.closeSync(read);}
    } catch(error){if(error.code!=='ENOENT')throw error;}
    const fd=fs.openSync(file,'a',0o600);
    try{fs.writeFileSync(fd,separator+line);fs.fsyncSync(fd);}finally{fs.closeSync(fd);}
  } finally{db.close();}
  return {receiptId:receipt.receiptId,sha256:receipt.sha256,recordedAt:receipt.recordedAt};
}
export function readReceipts(filename) {
  const file=path.resolve(filename);
  if(fs.statSync(file).size>67_108_864) throw new Error('Receipt file exceeds 64 MiB; split an archived copy before inspection');
  const receipts=[],invalid=[];
  fs.readFileSync(file,'utf8').split('\n').forEach((line,index)=>{
    if(!line.trim())return;
    try{
      const record=JSON.parse(line),{sha256,...body}=record;
      if(record.schemaVersion!==1||typeof sha256!=='string'||hash(body)!==sha256||!record.report)throw new Error('Receipt digest or schema mismatch');
      receipts.push({...record,line:index+1});
    }catch{invalid.push({line:index+1,error:'Invalid JSON, receipt schema or integrity digest'});}
  });
  return {receipts,invalid};
}
