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

test('proxy prefetch reuses complete related evidence and rejects incomplete indexes and stale revisions',async()=>{
  const {retrieveMemoryEvidence}=require('../memory-search-policy');
  let revision=1,fullIndex=true,relatedCalls=0;
  const memoryFor=async patientId=>({
    search:async()=>({revision,assessment:'no_match',entries:[]}),
    revision:async()=>({revision}),
    related:async()=>{relatedCalls++;return {coverage:{total:2,indexed:fullIndex?2:1},entries:[{patientId,text:'Patient prefers calls after dinner.'}]};}
  });
  const controller=createMemoryPrefetch({memoryFor,lookup:retrieveMemoryEvidence});
  const record={patientId:'demo-a'};
  controller.prefetch(record,'When should someone ring me?');
  await flush();
  const result=await controller.search(record,' when should someone ring me? ');
  assert.equal(result.relatedCandidates[0].patientId,'demo-a');
  assert.equal(relatedCalls,1);
  assert.equal(controller.metrics(record).hits,1);
  revision++;
  assert.equal((await controller.search(record,'When should someone ring me?')).revision,2);
  assert.equal(controller.metrics(record).invalidated,1);
  fullIndex=false;
  controller.prefetch(record,'When can I be called?');
  await flush();
  assert.equal(controller.metrics(record).ready,1);
  fullIndex=true;
  controller.prefetch(record,'When can I be called?');
  await flush();
  assert.equal(controller.metrics(record).ready,2);
  const priorCalls=relatedCalls;
  const exact=await controller.search(record,'Current dose of Zorbital?');
  assert.equal(exact.relatedCandidates.length,0);
  assert.equal(relatedCalls,priorCalls);
});
