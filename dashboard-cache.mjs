// Presentation-only snapshots. Fresh reads for actions use the original
// GitHub functions directly, never this cache.
export function createDashboardCache({now=Date.now,ttl=90000,maxEntries=1000,cooldown=()=>0}={}){
 const rows=new Map();let tail=Promise.resolve();
 const serialize=fn=>{const task=tail.then(fn);tail=task.catch(()=>{});return task};
 function peek(key){return rows.get(key)?.value}
 function invalidate(prefix){for(const key of rows.keys())if(key.startsWith(prefix))rows.delete(key)}
 async function read(key,fetch,{force=false,revision}={}){
  let row=rows.get(key);
  if(!row){row={};rows.set(key,row);if(rows.size>maxEntries){for(const [k,v] of rows){if(k!==key&&!v.pending){rows.delete(k);break}}}}
  const snapshot=()=>({value:row.value,stale:!!row.error||row.revision!==revision,asOf:row.asOf??null,retryAt:row.retryAt??null,error:row.error??null});
  if(row.pending){await row.pending;return snapshot()}
  const wait=Math.max(cooldown(),(row.retryAt||0)-now());
  if(wait){row.retryAt=now()+wait;row.error=row.error||'GitHub rate limit reached; refresh delayed.';return snapshot()}
  if(!force&&!row.error&&row.value!==undefined&&row.revision===revision&&now()-row.asOf<ttl)return snapshot();
  row.pending=serialize(async()=>{
   try{
    const wait=cooldown();if(wait){const e=Error('GitHub rate limit reached; refresh delayed.');e.retryAt=now()+wait;throw e}
    const value=await fetch();row.value=value;row.asOf=now();row.revision=revision;row.error=null;row.retryAt=null;
   }catch(e){const rateLimited=cooldown()>0||Number.isSafeInteger(e?.retryAt)&&e.retryAt>now();
    row.error=rateLimited?'GitHub rate limit reached; refresh delayed.':'GitHub could not refresh this data. Check access or connectivity and try again.';
    row.retryAt=Math.max(now()+60000,Number.isSafeInteger(e?.retryAt)?e.retryAt:0,now()+cooldown())}
   finally{delete row.pending}
   return snapshot();
  });
  return row.pending;
 }
 return {read,peek,invalidate};
}
