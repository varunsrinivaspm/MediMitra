'use strict';
const {createMemoryPrefetch}=require('../memory-prefetch');
const {retrieveMemoryEvidence}=require('../memory-search-policy');
const pause=ms=>new Promise(resolve=>setTimeout(resolve,ms));

(async()=>{
  const {createMemoryServer,demoCredentials}=await import('../../memory/server.js');
  const {memoryClient}=await import('../../memory/client.js');
  const instance=createMemoryServer({path:':memory:',credentials:demoCredentials,semanticEnabled:true});
  await new Promise(resolve=>instance.server.listen(0,'127.0.0.1',resolve));
  const url='http://127.0.0.1:'+instance.server.address().port;
  const patientId='demo-patient';
  const memory=memoryClient({url,token:'demo-voice-token',patientId});
  try{
    await memory.update('synthetic','Patient prefers follow-up calls after dinner.','preference');
    await memory.update('synthetic','Patient reports knee discomfort when climbing stairs.','stairs');
    await memory.update('synthetic','Patient reported Fictional Example Med 20 mg.','dose');
    for(let attempt=0;attempt<40;attempt++){
      const result=await memory.related('index warmup');
      if(result.coverage.indexed===result.coverage.total)break;
      if(attempt===39)throw Error('Index not ready');
      await pause(100);
    }
    const queries=['When do I want someone to ring me?','What did I say about going upstairs?','Current dose of Fictional Example Med?','Dose of Unrecorded Zorbital?'];
    const results=[];
    for(const query of queries){
      const controller=createMemoryPrefetch({memoryFor:async()=>memory,lookup:retrieveMemoryEvidence});
      const record={patientId};
      const start=performance.now();const direct=await retrieveMemoryEvidence(memory,query);const directMs=performance.now()-start;
      controller.prefetch(record,query);
      for(let attempt=0;attempt<100&&!controller.metrics(record).ready;attempt++)await pause(10);
      const hitStart=performance.now();const cached=await controller.search(record,query);const cachedMs=performance.now()-hitStart;
      results.push({query,directMs,cachedMs,hit:controller.metrics(record).hits===1,equivalent:JSON.stringify(direct)===JSON.stringify(cached),relatedCandidates:cached.relatedCandidates?.length||0});
    }
    console.log(JSON.stringify({synthetic:true,results,hits:results.filter(row=>row.hit).length,equivalent:results.filter(row=>row.equivalent).length},null,2));
  }finally{await new Promise(resolve=>instance.server.close(resolve));instance.close();}
})().catch(error=>{console.error(error.message);process.exitCode=1});
