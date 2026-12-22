'use strict';
const express=require('express');
const {randomBytes}=require('node:crypto');
const {memoryCompletionProxy}=require('./memory-llm-proxy.cjs');

async function listen(server){return new Promise(resolve=>server.listen(0,'127.0.0.1',()=>resolve('http://127.0.0.1:'+server.address().port)));}
async function close(server){return new Promise(resolve=>server.close(resolve));}

(async()=>{
  const {createMemoryServer,demoCredentials}=await import('../../memory/server.js');
  const {memoryClient}=await import('../../memory/client.js');
  const instance=createMemoryServer({path:':memory:',credentials:demoCredentials,semanticEnabled:true});
  const memoryUrl=await listen(instance.server);
  let server;
  try{
    const patientId='demo-patient';
    const memoryFor=patientId=>memoryClient({url:memoryUrl,token:'demo-voice-token',patientId});
    const memory=memoryFor(patientId);
    const old=await memory.update('synthetic-1','Patient reported taking Fictional Ember 10 mg.','old');
    await memory.correct('synthetic-2','Patient reported taking Fictional Ember 20 mg.','correction',old.entryId,{factKey:'medication-dose:fictional-ember',factValue:'20 mg',effectiveOn:'2026-12-22'});
    await memory.update('synthetic-3','Patient prefers follow-up calls after dinner.','preference');
    await memory.update('synthetic-4','Patient reports knee discomfort when climbing stairs.','stairs');
    for(let index=0;index<12;index++){
      await memory.update('synthetic-5','Fictional preference report: Patient prefers communication in Kannada, note '+index+'.','lang-'+index);
      await memory.update('synthetic-5','Fictional symptom report: Patient reports intermittent shoulder pain after activities, note '+index+'.','pain-'+index);
    }
    for(let attempt=0;attempt<40;attempt++){
      const related=await memory.related('index warmup');
      if(related.coverage.indexed===related.coverage.total)break;
      if(attempt===39)throw Error('Semantic index not ready');
      await new Promise(resolve=>setTimeout(resolve,250));
    }
    const capability=randomBytes(18).toString('hex');
    const key=randomBytes(18).toString('hex');
    const timing=[];
    const app=express();app.use(express.json({limit:'64kb'}));
    app.post('/v1/chat/completions',memoryCompletionProxy({apiKey:key,resolveSession:(id,token)=>id==='synthetic-session'&&token===capability?patientId:null,memoryFor,onTiming:value=>timing.push(value)}));
    server=await new Promise(resolve=>{const listener=app.listen(0,'127.0.0.1',()=>resolve(listener))});
    const cases=[
      {id:'corrected',question:'What is the current dose of Fictional Ember?',expect:/(?:20|twenty)\s*(?:mg|milligrams)/i},
      {id:'missing',question:'What is my current dose of Unrecorded Zorbital?',expect:/^I could not find a matching report in your recorded history\. Could you clarify the topic\?$/},
      {id:'paraphrased-preference',question:'When do I want someone to ring me?',expect:/after dinner/i},
      {id:'missing-nonclinical',question:'What passport number did I mention?',expect:/(?:no|not|cannot|couldn't|unable|don't|unknown)/i},
      {id:'stairs-provider-transcript',question:'what did i say about going upstairs',history:[{role:'assistant',content:'Hello, this is the synthetic MediMitra read-only memory test. Ask me about a past report.'}],expect:/(?=.*knee)(?=.*(?:stairs|upstairs))/i},
      {id:'multi-turn-preference',question:'when do i want someone to ring me',history:[{role:'assistant',content:'Hello, ask me about a past report.'},{role:'user',content:'what did i say about going upstairs'},{role:'assistant',content:'No patient-reported statement matches going upstairs. The closest related entry mentions climbing stairs in the context of knee discomfort.'},{role:'user',content:'when do i want'},{role:'assistant',content:'The provided evidence does not contain a record of such a statement.'}],expect:/after dinner/i},
    ];
    const results=[];
    for(const scenario of cases){
      const start=performance.now();let firstTokenMs=null,answer='',pending='',done=false;
      const response=await fetch('http://127.0.0.1:'+server.address().port+'/v1/chat/completions',{method:'POST',headers:{Authorization:'Bearer '+key,'Content-Type':'application/json'},body:JSON.stringify({messages:[{role:'system',content:`You are the synthetic read-only MediMitra memory test assistant. Answer briefly, directly and only from the patient-reported evidence supplied by the memory proxy. If the evidence does not answer the question, say so. Never claim to save or change anything. [medimitra-session:synthetic-session:${capability}]`},...(scenario.history||[]),{role:'user',content:scenario.question}]})});
      if(response.ok){
        const decoder=new TextDecoder();
        for await(const chunk of response.body){
          pending+=decoder.decode(chunk,{stream:true});
          const lines=pending.split('\n');pending=lines.pop();
          for(const line of lines){
            if(!line.startsWith('data: '))continue;
            const data=line.slice(6).trim();
            if(data==='[DONE]'){done=true;continue;}
            const content=JSON.parse(data).choices?.[0]?.delta?.content;
            if(content){firstTokenMs??=performance.now()-start;answer+=content;}
          }
        }
      }
      results.push({id:scenario.id,status:response.status,streamDone:done,firstTokenMs,answer,passed:response.ok&&done&&scenario.expect.test(answer),timing:timing.at(-1)});
    }
    console.log(JSON.stringify({synthetic:true,model:'qwen3:4b-instruct',results,passed:results.filter(result=>result.passed).length,total:results.length},null,2));
  }finally{if(server)await close(server);await close(instance.server);instance.close();}
})().catch(error=>{console.error(error.message);process.exitCode=1});
