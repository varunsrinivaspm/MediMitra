'use strict';

const MAX_QUERIES = 8;
const CACHE_TTL_MS = 10000;
const normalize = query => query.normalize('NFKC').toLowerCase().trim().replace(/\s+/g,' ');

// Each prefetched result is bound to the active intake and the exact normalized
// query. A version check prevents use after a write from any channel.
function createMemoryPrefetch({memoryFor,now=Date.now,lookup=(memory,query)=>memory.search(query)}) {
  const sessions = new WeakMap();
  function get(record) {
    if (!sessions.has(record)) sessions.set(record,{cache:new Map(),metrics:{started:0,ready:0,hits:0,misses:0,invalidated:0,failures:0}});
    return sessions.get(record);
  }
  function prefetch(record, query) {
    const key=normalize(query);
    if (!key || key.length>500 || !record.patientId) return;
    const {cache,metrics}=get(record);
    const existing=cache.get(key);
    if (existing && now()-existing.startedAt<CACHE_TTL_MS) return;
    if (cache.size>=MAX_QUERIES) cache.delete(cache.keys().next().value);
    const item={startedAt:now(),result:null};
    cache.set(key,item);
    metrics.started++;
    // The caller does not wait for speculative work to finish.
    void Promise.resolve().then(async()=>{
      const memory=await memoryFor(record.patientId);
      const result=await lookup(memory,query);
      if (cache.get(key)!==item) return;
      if (!Number.isInteger(result.revision)||result.cacheable===false) {cache.delete(key);return;}
      item.result=result;
      metrics.ready++;
    }).catch(()=>{metrics.failures++;if(cache.get(key)===item)cache.delete(key);});
  }
  async function search(record,query) {
    const {cache,metrics}=get(record);
    const key=normalize(query);
    const item=cache.get(key);
    const memory=await memoryFor(record.patientId);
    if (item?.result && now()-item.startedAt<CACHE_TTL_MS && typeof memory.revision==='function') {
      const version=await memory.revision().catch(()=>null);
      if (version?.revision===item.result.revision && cache.get(key)===item) {
        metrics.hits++;
        return item.result;
      }
      metrics.invalidated++;
      cache.delete(key);
    }
    metrics.misses++;
    return lookup(memory,query);
  }
  function invalidate(record) {get(record).cache.clear();}
  function metrics(record) {return {...get(record).metrics};}
  return {prefetch,search,invalidate,metrics};
}
module.exports={createMemoryPrefetch};
