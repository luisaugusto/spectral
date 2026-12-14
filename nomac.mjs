import {readFileSync} from 'node:fs';
import {homedir} from 'node:os';
import {randomUUID,createHash} from 'node:crypto';
export const NOMAC_LIMITS=Object.freeze({max_duration_seconds:3600,idle_timeout_seconds:420,spend_cap_microunits:'3000000'});
export function nomacKey(){
 if(process.env.NOMAC_API_KEY?.startsWith('nmk_'))return process.env.NOMAC_API_KEY;
 try{const x=JSON.parse(readFileSync(homedir()+'/.nomac/credentials.json','utf8'));return Object.values(x).find(v=>typeof v==='string'&&/^nmk_[A-Za-z0-9_-]+$/.test(v))||null}catch{return null}
}
export async function mac(url,{method='GET',body,key,signal}={}){
 const token=nomacKey();if(!token)throw Error('NoMac is not connected.');
 const timeout=AbortSignal.timeout(65000);
 const r=await fetch('https://nomac.app/api/v1'+url,{method,signal:signal?AbortSignal.any([signal,timeout]):timeout,redirect:'error',headers:{authorization:'Bearer '+token,'content-type':'application/json',...(key?{'Idempotency-Key':key}:{})},...(body===undefined?{}:{body:JSON.stringify(body)})});
 const d=await r.json().catch(()=>({}));
 if(!r.ok){const e=Error('NoMac '+r.status+': '+(d.error?.code||'request failed')+(d.error?.message?' ('+d.error.message+')':''));e.status=r.status;throw e}
 return d;
}
export const sessionPath=id=>{if(typeof id!=='string'||!/^ses_[\w-]{6,120}$/.test(id))throw Error('Invalid NoMac session ID.');return '/mac/sessions/'+id};
export async function remote(id,argv,options={}){
 const d=await mac(sessionPath(id)+'/jobs?wait=35',{method:'POST',key:randomUUID(),body:{argv,cwd:options.cwd,timeout_seconds:options.timeout||300},signal:options.signal});
 return {...(d.job||{}),...d};
}
export async function waitJob(id,d,signal){
 for(let n=0;n<100&&typeof d.exit_code!=='number';n++){
 const j=d.job_id||d.job?.id||d.id;
 if(!j||!/^[\w-]+$/.test(j)||['failed','canceled','cancelled','timed_out'].includes(d.state))throw Error('NoMac command did not complete.');
 const x=await mac(sessionPath(id)+'/jobs/'+j+'?wait=35',{signal});d={...(x.job||{}),...x};
 }
 if(typeof d.exit_code!=='number')throw Error('NoMac command timed out.');
 return d;
}
export function bytes(d){return d.content_base64?Buffer.from(d.content_base64,'base64'):Buffer.from(d.content||'',d.encoding==='base64'?'base64':'utf8')}
export async function readRemote(id,p,{signal,max=3*1024*1024}={}){
 const d=await mac(sessionPath(id)+'/files?path='+encodeURIComponent(p)+'&max_bytes='+max,{signal});
 if(d.truncated)throw Error('Remote file exceeds the preview limit.');
 return bytes(d);
}


const SOURCE='/tmp/spectral-source.bundle';
const CHUNK_BYTES=2*1024*1024;
// Keep repo bytes on NoMac's authenticated API; do not follow public upload links.
export async function transferBundle(id,bytes,signal,{write=mac,run=remote,wait=waitJob}={}){
 if(!Buffer.isBuffer(bytes)||bytes.length<1||bytes.length>75*1024*1024)throw Error('Invalid source bundle size.');
 const endpoint=sessionPath(id)+'/files';
 const chunks=[];
 for(let offset=0;offset<bytes.length;offset+=CHUNK_BYTES){
  signal?.throwIfAborted();
  const path=SOURCE+'.part-'+chunks.length;
  const part=bytes.subarray(offset,offset+CHUNK_BYTES);
  try{await write(endpoint,{method:'POST',body:{path,content_base64:part.toString('base64')},signal});}
  catch(e){if(signal?.aborted)throw e;throw Error('NoMac source transfer failed on part '+(chunks.length+1)+': '+e.message);}
  chunks.push(path);
 }
 const script='umask 077; destination="$1"; shift; /bin/cat "$@" > "$destination" && /usr/bin/shasum -a 256 "$destination" && /bin/rm -f "$@"';
 const result=await wait(id,await run(id,['/bin/sh','-c',script,'spectral-transfer',SOURCE,...chunks],{signal}),signal);
 const expected=createHash('sha256').update(bytes).digest('hex');
 if(result.exit_code!==0||String(result.stdout||'').trim().split(/\s+/)[0]!==expected)throw Error('NoMac could not assemble or verify the source bundle; repository code was not run.');
}
