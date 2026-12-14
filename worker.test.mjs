import {test} from 'node:test';
import assert from 'node:assert/strict';
import {checkAccount} from './worker.mjs';

const unsigned={apple_accounts:[],identities:[],profiles:[],waiting_keys:[]};
const fixture=(apple,secrets={secrets:[]})=>async path=>{
 if(path==='/apple')return apple;
 if(path==='/secrets')return secrets;
 assert.fail('Preflight must not allocate a session');
};
test('NoMac production response confirms an unsigned account',async()=>{
 await checkAccount(undefined,fixture(unsigned));
 await checkAccount(undefined,fixture(unsigned,{secrets:[{delivery:'on_request'}]}));
});
test('NoMac preflight still blocks signing, automatic secrets, and unknown status',async()=>{
 for(const k of Object.keys(unsigned)){
  await assert.rejects(checkAccount(undefined,fixture({...unsigned,[k]:[{}]})),/signing configured or pending/);
 }
 await assert.rejects(checkAccount(undefined,fixture({})),/response was not recognized/);
 await assert.rejects(checkAccount(undefined,fixture(unsigned,{secrets:[{delivery:'every_mac'}]})),/installs secrets on every Mac/);
 await assert.rejects(checkAccount(undefined,fixture(unsigned,{})),/Could not verify which NoMac secrets/);
});
