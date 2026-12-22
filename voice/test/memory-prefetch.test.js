'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {createMemoryPrefetch}=require('../memory-prefetch');

const flush = () => new Promise(resolve=>setImmediate(resolve));

test('speculation is patient and query scoped, revision checked and time bounded',async()=>{
  let clock=1;
  let revision=1;
  let searches=0;
  const memoryFor=async patientId=>({
    search:async query=>{searches++;return {revision,entries:[{patientId,query,revision}]};},
    revision:async()=>({revision}),
  });
  const prefetch=createMemoryPrefetch({memoryFor,now:()=>clock});
  const first={patientId:'demo-a'},second={patientId:'demo-b'};
  prefetch.prefetch(first,'What dose?');
  await flush();
  assert.equal(searches,1);
  assert.equal((await prefetch.search(first,'  WHAT DOSE? ')).entries[0].patientId,'demo-a');
  assert.equal(prefetch.metrics(first).hits,1);
  assert.equal(searches,1);
  const other=await prefetch.search(second,'What dose?');
  assert.equal(other.entries[0].patientId,'demo-b');
  revision=2;
  assert.equal((await prefetch.search(first,'What dose?')).revision,2);
  assert.equal(prefetch.metrics(first).invalidated,1);
  prefetch.prefetch(first,'current meds');
  await flush();
  clock+=11000;
  await prefetch.search(first,'current meds');
  assert.equal(prefetch.metrics(first).misses,2);
});

test('a pending speculative request never blocks direct retrieval or populates a cleared cache',async()=>{
  let resolve;
  let count=0;
  const first={patientId:'demo-a'};
  const controller=createMemoryPrefetch({memoryFor:async()=>({
    search:query=>++count===1?new Promise(r=>{resolve=r;}):Promise.resolve({revision:2,entries:[query]}),
    revision:async()=>({revision:2}),
  })});
  controller.prefetch(first,'same query');
  await flush();
  assert.deepEqual((await controller.search(first,'same query')).entries,['same query']);
  controller.invalidate(first);
  resolve({revision:1,entries:['stale']});
  await flush();
  assert.equal((await controller.search(first,'same query')).revision,2);
  assert.equal(controller.metrics(first).hits,0);
});
