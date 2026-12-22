'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const express=require('express');
const memoryTools=require('../memory-tools');

test('nonclinical lexical miss exposes semantic candidates separately; exact dose miss stays empty',async()=>{
  const record={patientId:'p',intakeId:'i',memoryToken:'token',memoryExpires:Date.now()+60000};
  let calls=0;
  const memory={search:async()=>({entries:[],assessment:'no_match',unmatchedTerms:['query']}),related:async()=>{calls++;return {assessment:'candidate_only',entries:[{entryId:'e',text:'Patient prefers calls after dinner.'}]}}};
  const app=express();app.use(express.json());memoryTools(app,{intakes:new Map([['i',record]]),memoryFor:async()=>memory,now:Date.now});
  const server=await new Promise(resolve=>{const listener=app.listen(0,'127.0.0.1',()=>resolve(listener))});
  const send=async query=>fetch('http://127.0.0.1:'+server.address().port+'/tools/search-memory',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({intake_id:'i',memory_session:'token',query})}).then(r=>r.json());
  try{
    const preference=await send('When should someone ring me?');assert.equal(preference.assessment,'no_match');assert.equal(preference.relatedAssessment,'candidate_only');assert.equal(preference.relatedCandidates[0].entryId,'e');assert.deepEqual(preference.entries,[]);
    const exact=await send('Current dose of Zorbital?');assert.equal(exact.assessment,'no_match');assert.equal(exact.relatedCandidates,undefined);assert.equal(calls,1);
    const hindi=await send('मेरी दवा की खुराक क्या है?');assert.equal(hindi.assessment,'no_match');assert.equal(hindi.relatedCandidates,undefined);assert.equal(calls,1);
  }finally{await new Promise(resolve=>server.close(resolve))}
});
