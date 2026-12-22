'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {createTurnIngestion}=require('../turn-ingestion');
const {extractCandidates}=require('../local-fact-extraction');
const flush=()=>new Promise(resolve=>setImmediate(resolve));

test('raw turn capture coalesces newer snapshots without blocking on local extraction',async()=>{
  const captures=[],candidates=[];
  let finish;
  const memory={captureTurns:async(id,sequence,turns)=>{captures.push({id,sequence,turns});return {accepted:true,sequence}},saveCandidates:async(id,sequence,facts)=>{candidates.push({id,sequence,facts});return {accepted:sequence===captures.at(-1).sequence}}};
  let calls=0;
  const ingestion=createTurnIngestion({memoryFor:async()=>memory,extractCandidates:turns=>++calls===1?new Promise(resolve=>{finish=resolve}):Promise.resolve([{text:'new',turnId:'3',quote:'20 mg'}])});
  const record={patientId:'p',intakeId:'i',captureTurns:true};
  const first=[{id:1,role:'user',text:'10 mg'},{id:2,role:'assistant',text:'Correct?'}];
  ingestion.capture(record,first);
  await flush();
  ingestion.capture(record,[...first,{id:3,role:'user',text:'20 mg'},{id:4,role:'assistant',text:'Confirmed'},{id:5,role:'user',text:'par',interim:true}]);
  await flush();
  assert.equal(captures.length,2);
  assert.equal(captures[1].turns.length,4);
  finish([{text:'old',turnId:'1',quote:'10 mg'}]);
  const metrics=await ingestion.flush(record);
  assert.equal(metrics.stale,1);
  assert.equal(metrics.extractions,1);
  assert.equal(candidates.at(-1).sequence,2);
});

test('local extraction drops unsupported or assistant-attributed quotes',async()=>{
  const turns=[{id:'1',role:'user',text:'I take 10 mg.'},{id:'2',role:'assistant',text:'You take 99 mg?'}];
  const fetcher=async(url,options)=>{
    assert.equal(url,'http://127.0.0.1:11434/api/chat');
    assert.equal(JSON.parse(options.body).stream,false);
    return {ok:true,json:async()=>({message:{content:JSON.stringify({facts:[{text:'10 mg reported',turnId:'1',quote:'10 mg'},{text:'99 mg',turnId:'2',quote:'99 mg'},{text:'not supported',turnId:'1',quote:'wrong quote'}]})}})};
  };
  assert.deepEqual(await extractCandidates(turns,{fetcher}),[{text:'10 mg reported',turnId:'1',quote:'10 mg'}]);
});

test('a transient snapshot failure retries the same revision and extraction never promotes a failed write',async()=>{
  let attempts=0,extractions=0;
  const memory={captureTurns:async(id,sequence)=>{if(++attempts===1)throw Error('temporary unavailable');return {accepted:true,sequence}},saveCandidates:async()=>({accepted:true})};
  const ingestion=createTurnIngestion({memoryFor:async()=>memory,extractCandidates:async()=>{extractions++;return []}});
  const record={patientId:'p',intakeId:'i',captureTurns:true};
  ingestion.capture(record,[{id:1,role:'user',text:'Example'},{id:2,role:'assistant',text:'Confirmed'}]);
  const result=await ingestion.flush(record);
  assert.equal(attempts,2);assert.equal(extractions,1);assert.equal(result.retries,1);assert.equal(result.failures,0);
});

test('candidate extraction retains caller evidence when generated dosage or negation changes',async()=>{
  const turns=[{id:'1',role:'user',text:'Correction: I take Example Med 20 mg now.'},{id:'2',role:'user',text:'I am not allergic to Example Pollen.'},{id:'3',role:'user',text:'I do not know my medication dose.'}];
  const fetcher=async()=>({ok:true,json:async()=>({message:{content:JSON.stringify({facts:[{text:'The dose is 2 mg.',turnId:'1',quote:turns[0].text},{text:'The caller is allergic to Example Pollen.',turnId:'2',quote:turns[1].text}]})}})});
  const result=await extractCandidates(turns,{fetcher});
  assert.deepEqual(result.map(fact=>fact.text),turns.map(turn=>turn.text));
});

test('code-switched candidates preserve named entities, negation and non-ASCII numbers',async()=>{
  const turns=[
    {id:'1',role:'user',text:'Mera Example Med dose 20 mg hai.'},
    {id:'2',role:'user',text:'मुझे Example Cedar से एलर्जी नहीं है।'},
    {id:'3',role:'user',text:'ನನಗೆ Example Cedar ಅಲರ್ಜಿ ಇದೆ.'},
    {id:'4',role:'user',text:'मैं Example Med २० mg लेता हूँ।'},
  ];
  const texts=['The example medication dose is 20 mg.','The caller has an allergy to Example Cedar.','The caller does not have an allergy to Example Cedar.','The caller takes Example Med 2 mg.'];
  const fetcher=async()=>({ok:true,json:async()=>({message:{content:JSON.stringify({facts:turns.map((turn,index)=>({text:texts[index],turnId:turn.id,quote:turn.text}))})}})});
  assert.deepEqual((await extractCandidates(turns,{fetcher})).map(fact=>fact.text),turns.map(turn=>turn.text));
});
