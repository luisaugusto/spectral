import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createRateGuard,splitResponse} from './github-rate.mjs';
import {createDashboardCache} from './dashboard-cache.mjs';

test('GraphQL headers and errors are parsed with reset and secondary retry windows',()=>{
 let time=1000000;const rate=createRateGuard({now:()=>time});
 const {headers,body}=splitResponse('HTTP/2.0 200 OK\r\nX-Ratelimit-Remaining: 0\r\nX-Ratelimit-Reset: 1060\r\n\r\n{"data":{}}');
 assert.deepEqual(JSON.parse(body),{data:{}});
 rate.observe('graphql',{headers});assert.equal(rate.delayFor('graphql'),61000);assert.equal(rate.delayFor('rest'),0);
 assert.throws(()=>rate.assertAvailable('graphql'),/Retry after/);
 time+=61001;rate.assertAvailable('graphql');
 rate.observe('graphql',{error:'secondary rate limit',headers:{'retry-after':'90'}});
 assert.equal(rate.delayFor('rest'),91000);assert.throws(()=>rate.assertAvailable('rest'),/Retry after/);
 time+=91001;rate.assertAvailable('rest');
 rate.observe('graphql',{error:'API rate limit already exceeded'});assert.equal(rate.delayFor('graphql'),120000);
 time+=120001;rate.observe('graphql',{error:'API rate limit already exceeded'});assert.equal(rate.delayFor('graphql'),240000);
});

test('presentation cache coalesces force requests, refreshes on same-head revision and retains stale display on cooldown',async()=>{
 let time=1000,wait=0,calls=0;const cache=createDashboardCache({now:()=>time,ttl:180000,cooldown:()=>wait});
 let complete;const fetch=()=>{calls++;return new Promise(r=>complete=r)};
 const a=cache.read('repo:10',fetch,{revision:'head:1'});const b=cache.read('repo:10',fetch,{force:true,revision:'head:1'});
 await Promise.resolve();assert.equal(calls,1);complete({count:1,digest:'old'});
 assert.deepEqual(await a,await b);assert.equal(cache.peek('repo:10').count,1);
 const c=await cache.read('repo:10',()=>assert.fail('unexpected request'),{revision:'head:1'});assert.equal(c.stale,false);
 const d=await cache.read('repo:10',()=>{calls++;return {count:0}},{revision:'head:2'});assert.equal(d.value.count,0);
 time+=180001;wait=5000;
 const stale=await cache.read('repo:10',()=>assert.fail('cooldown skipped'),{revision:'head:2',force:true});assert.equal(stale.stale,true);assert.equal(stale.value.count,0);assert.equal(stale.retryAt,time+5000);
 time+=5001;wait=0;assert.equal((await cache.read('repo:10',()=>{throw Error('offline')},{revision:'head:2'})).stale,true);assert.equal(cache.peek('repo:10').count,0);
 const empty=await cache.read('other',()=>{throw Error('rate limited')});assert.equal(empty.stale,true);assert.equal(empty.value,undefined);
});
