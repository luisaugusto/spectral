import {lstatSync,openSync,readSync,closeSync,constants} from 'node:fs';
import path from 'node:path';
import {gh} from './github.mjs';
import {validRepo} from './core.mjs';

export const MAX_SCREENSHOTS=6;
export const MAX_SCREENSHOT_BYTES=10*1024*1024;
export const PNG_HEADER=Buffer.from('89504e470d0a1a0a','hex');
const filename=/^[a-zA-Z0-9_-]{1,120}\.png$/;
export const issueScreenshots=(shots,issue)=>shots.filter(name=>name.startsWith('issue-'+issue+'-'));

function isLocalPng(file){
 let fd;
 try{
  const info=lstatSync(file);
  if(!info.isFile()||info.size<=PNG_HEADER.length||info.size>MAX_SCREENSHOT_BYTES)return false;
  fd=openSync(file,constants.O_RDONLY|constants.O_NOFOLLOW);
  const header=Buffer.alloc(PNG_HEADER.length);
  return readSync(fd,header)===header.length&&header.equals(PNG_HEADER);
 }catch{return false}finally{if(fd!==undefined)closeSync(fd)}
}

export async function publishScreenshots({repo,number,target,run,shots,commit,capturedBeforeRefresh},cli=gh){
 const requested=[...new Set(shots||[])].slice(0,MAX_SCREENSHOTS);
 if(!requested.length)return '';
 if(capturedBeforeRefresh)return ' Screenshots stay in the job details because they were captured before the target branch update.';
 const fallback=' Screenshots could not be confirmed on GitHub; they remain in the job details.';
 if(!validRepo(repo)||!Number.isSafeInteger(number)||number<1||!['issue','pr'].includes(target))return fallback;
 const files=requested.filter(name=>typeof name==='string'&&filename.test(name)).map(name=>path.resolve(run,name)).filter(isLocalPng);
 if(!files.length)return fallback;
 const revision=/^[a-f0-9]{40}$/.test(commit||'')?' for commit `'+commit+'`':'';
 const body='### Spectral Simulator screenshots\n\nCaptured with synthetic data'+revision+'.';
 try{
  await cli(target,'comment',String(number),'-R',repo,'--body',body,
   ...files.flatMap(file=>['--attach',file+'#'+path.basename(file,'.png').replace(/[-_]+/g,' ')]));
  return ' Posted '+files.length+' Simulator screenshot'+(files.length===1?'':'s')+' to GitHub.'+(files.length<requested.length?' Some captures could not be attached.':'');
 }catch{return fallback}
}
