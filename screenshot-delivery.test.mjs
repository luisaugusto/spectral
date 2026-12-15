import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,symlinkSync,rmSync,truncateSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {publishScreenshots,issueScreenshots,MAX_SCREENSHOT_BYTES,PNG_HEADER} from './screenshot-delivery.mjs';

const png=Buffer.concat([PNG_HEADER,Buffer.from('simulator fixture')]);
function fixture(t){
 const run=mkdtempSync(path.join(tmpdir(),'spectral-shots-'));
 t.after(()=>rmSync(run,{recursive:true,force:true}));
 writeFileSync(path.join(run,'set-main.png'),png);
 return {repo:'owner/repo',number:42,target:'pr',run};
}

test('attaches declared Simulator screenshots to the exact PR via GitHub CLI',async t=>{
 const input=fixture(t),calls=[];
 const note=await publishScreenshots({...input,shots:['set-main.png','set-main.png'],commit:'a'.repeat(40)},async (...args)=>calls.push(args));
 assert.equal(calls.length,1);
 assert.deepEqual(calls[0].slice(0,6),['pr','comment','42','-R','owner/repo','--body']);
 assert.match(calls[0][6],/a{40}/);
 assert.deepEqual(calls[0].slice(7),['--attach',path.join(input.run,'set-main.png')+'#set main']);
 assert.match(note,/Posted 1 Simulator screenshot/);
});

test('routes batched design screenshots only to their named issue',async t=>{
 const input=fixture(t),calls=[];
 for(const file of ['issue-42-summary.png','issue-420-summary.png','unassigned.png'])writeFileSync(path.join(input.run,file),png);
 const shots=issueScreenshots(['issue-42-summary.png','issue-420-summary.png','unassigned.png'],42);
 await publishScreenshots({...input,target:'issue',shots},async (...args)=>calls.push(args));
 assert.equal(calls[0][0],'issue');
 assert.equal(calls[0].filter(v=>v==='--attach').length,1);
 assert.match(calls[0].at(-1),/issue-42-summary\.png#/);
});

test('does not attach missing, oversized, non-PNG, symlink or outside files',async t=>{
 const input=fixture(t),calls=[];
 symlinkSync(path.join(input.run,'set-main.png'),path.join(input.run,'symlink.png'));
 writeFileSync(path.join(input.run,'bad.png'),'not PNG');
 writeFileSync(path.join(input.run,'large.png'),png);
 truncateSync(path.join(input.run,'large.png'),MAX_SCREENSHOT_BYTES+1);
 const message=await publishScreenshots({...input,shots:['../other.png','symlink.png','bad.png','large.png','missing.png']},async (...args)=>calls.push(args));
 assert.equal(calls.length,0);
 assert.match(message,/remain in the job details/);
});

test('does not retry an uncertain comment write or block a successful source push',async t=>{
 const input=fixture(t);let attempts=0;
 const message=await publishScreenshots({...input,shots:['set-main.png']},async ()=>{attempts++;throw Error('upload not confirmed')});
 assert.equal(attempts,1);
 assert.match(message,/could not be confirmed/);
});

test('does not publish captures from a change that was reapplied without revalidation',async t=>{
 const input=fixture(t);
 const note=await publishScreenshots({...input,shots:['set-main.png'],capturedBeforeRefresh:true},async ()=>assert.fail('unexpected comment'));
 assert.match(note,/before the target branch update/);
});
