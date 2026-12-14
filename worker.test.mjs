import {test} from 'node:test';
import assert from 'node:assert/strict';
import {checkAccount,sessionOptions} from './worker.mjs';

const fixture=secrets=>async path=>{
 assert.equal(path,'/secrets','Preflight must not check Apple signing or allocate a session');
 return secrets;
};
test('NoMac preflight no longer checks Apple signing and permits on-request secrets',async()=>{
 await checkAccount(undefined,fixture({secrets:[]}));
 await checkAccount(undefined,fixture({secrets:[{delivery:'on_request'}]}));
});
test('NoMac preflight still blocks automatically installed secrets and unknown secret status',async()=>{
 await assert.rejects(checkAccount(undefined,fixture({secrets:[{delivery:'every_mac'}]})),/installs secrets on every Mac/);
 await assert.rejects(checkAccount(undefined,fixture({})),/Could not verify which NoMac secrets/);
});

test('NoMac session start sends the spend cap as a string with the configured session limits',()=>{
 const request=sessionOptions({id:'test-job'});
 assert.equal(request.key,'test-job');
 assert.deepEqual(JSON.parse(JSON.stringify(request.body)),{
  limits:{max_duration_seconds:3600,idle_timeout_seconds:420,spend_cap_microunits:'3000000'},
  access:{drive:'none',prompts:'ask'},
 });
});
