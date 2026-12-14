import {test} from 'node:test';
import assert from 'node:assert/strict';
import {checkAccount,sessionOptions,codexOptions,codexFailure} from './worker.mjs';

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

test('isolating Codex keeps a valid inert transport for every disabled entry',()=>{
 const opts=codexOptions([{name:'codex_app',enabled:false,transport:{type:'stdio'}},{name:'github',enabled:true,transport:{type:'streamable_http'}}],'/tmp/test.sock');
 assert.ok(opts.includes('mcp_servers.codex_app={command="/usr/bin/false",enabled=false}'));
 assert.ok(opts.includes('mcp_servers.github={url="http://127.0.0.1:1",enabled=false}'));
 assert.ok(opts.some(v=>v.startsWith('mcp_servers.spectral_nomac=')&&v.includes('required=true')&&v.includes('default_tools_approval_mode="approve"')));
 assert.throws(()=>codexOptions([{name:'unknown',transport:{type:'unknown'}}],'/tmp/test.sock'),/cannot isolate/);
});
test('Codex errors identify startup failures without exposing raw CLI logs',()=>{
 assert.equal(codexFailure('Error loading config.toml: invalid transport\nin `mcp_servers.codex_app`\nuntrusted detail',1),'Codex could not load the job configuration (mcp_servers.codex_app): invalid MCP transport.');
 assert.equal(codexFailure('private details',1),'Codex exited before returning a result (exit 1).');
});
