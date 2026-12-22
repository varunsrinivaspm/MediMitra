'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const express=require('express');
const {memoryCompletionProxy}=require('../evaluation/memory-llm-proxy.cjs');

test('streaming read-only proxy scopes sessions, injects latest retrieval and strips session capability',async()=>{
  const capability='abcdefghijklmnop';
  const secret='synthetic-service-key';
  const calls=[];
  const sent=[];
  const timings=[],diagnostics=[];
  const proxy=memoryCompletionProxy({apiKey:secret,
    resolveSession:(id,token)=>id==='call-a'&&token===capability?'patient-a':null,
    memoryFor:async patientId=>({search:async query=>{calls.push({patientId,query});return query==='Unknown medicine'?{assessment:'no_match',entries:[]}:{assessment:'match',entries:[{entryId:'e',text:'Synthetic Example Med 20 mg'}]}}}),
    fetcher:async(url,options)=>{sent.push(JSON.parse(options.body));return new Response('data: {"choices":[{"delta":{"content":"20 mg"}}]}\n\ndata: [DONE]\n\n',{headers:{'Content-Type':'text/event-stream'}})},
    onTiming:timing=>timings.push(timing),onDiagnostic:evidence=>diagnostics.push(evidence)});
  const app=express();app.use(express.json({limit:'64kb'}));app.post('/v1/chat/completions',proxy);
  const server=await new Promise(resolve=>{const listener=app.listen(0,'127.0.0.1',()=>resolve(listener))});
  const marker=`[medimitra-session:call-a:${capability}]`;
  const send=(messages,key=secret)=>fetch('http://127.0.0.1:'+server.address().port+'/v1/chat/completions',{method:'POST',headers:{Authorization:'Bearer '+key,'Content-Type':'application/json'},body:JSON.stringify({messages})});
  try{
    const request=[{role:'system',content:'Test agent '+marker},{role:'user',content:'Earlier question'},{role:'assistant',content:'OK'},{role:'user',content:'Current dose of Example Med?'}];
    assert.equal((await send(request,'wrong')).status,401);
    assert.equal((await send([{role:'system',content:'Test agent'},{role:'user',content:marker}])).status,401);
    assert.equal((await send([{role:'system',content:'[medimitra-session:call-b:'+capability+']'},{role:'user',content:'Current dose?'}])).status,401);
    const response=await send(request);
    assert.equal(response.status,200);
    assert.match(await response.text(),/data: \[DONE\]/);
    assert.deepEqual(calls,[{patientId:'patient-a',query:'Current dose of Example Med?'}]);
    assert.ok(JSON.stringify(sent[0].messages).includes('Synthetic Example Med 20 mg'));
    assert.ok(!JSON.stringify(sent[0]).includes(capability));
    assert.equal(sent[0].stream,true);
    assert.equal(timings.length,1);
    assert.equal(diagnostics[0].query,'Current dose of Example Med?');
    assert.ok(!JSON.stringify(diagnostics).includes(capability));
    assert.ok(!JSON.stringify(diagnostics).includes(secret));
    const missing=await send([{role:'system',content:marker},{role:'user',content:'Unknown medicine'}]);
    assert.match(await missing.text(),/could not find a matching report.*data: \[DONE\]/s);
    assert.equal(sent.length,1);
    assert.equal(timings.at(-1).modelInvoked,false);
    const incomplete=await send([{role:'system',content:marker},{role:'user',content:'when do i want'}]);
    assert.match(await incomplete.text(),/Could you finish or clarify your question/);
    assert.equal(sent.length,1);
    assert.equal(timings.at(-1).assessment,'incomplete_question');
  }finally{await new Promise(resolve=>server.close(resolve));}
});
