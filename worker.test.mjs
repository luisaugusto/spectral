import {test} from 'node:test';
import assert from 'node:assert/strict';
import {checkAccount} from './worker.mjs';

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
