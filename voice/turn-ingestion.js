'use strict';

// Track the latest finalized transcript snapshot per active session. Coalesce
// updates while extraction runs, but keep persistence independent of extraction.
function createTurnIngestion({memoryFor,extractCandidates}) {
  const states=new WeakMap();
  function get(record) {
    if(!states.has(record))states.set(record,{latest:null,sequence:0,write:null,extract:null,stored:null,extractedSequence:0,attemptedSequence:0,metrics:{snapshots:0,extractions:0,stale:0,failures:0,retries:0}});
    return states.get(record);
  }
  function normalized(lines) {
    const turns=lines.filter(line=>!line.interim&&['user','assistant'].includes(line.role)&&typeof line.text==='string'&&line.text.trim()).slice(-100)
      .map(line=>({id:String(line.id),role:line.role,text:line.text.trim().slice(0,1000),interrupted:line.interrupted===true}));
    while(Buffer.byteLength(JSON.stringify(turns))>28000)turns.shift();
    return turns;
  }
  async function retry(operation,state,stillRelevant) {
    try {return await operation();}
    catch(error){
      if(error.status&&error.status<500)throw error;
      if(!stillRelevant())throw error;
      state.metrics.retries++;
      await new Promise(resolve=>setTimeout(resolve,100));
      if(!stillRelevant())throw error;
      return operation();
    }
  }
  function scheduleExtraction(record,state) {
    if(state.extract||!state.stored||state.stored.sequence<=state.extractedSequence)return;
    const saved=state.stored;
    if(saved.turns.at(-1)?.role!=='assistant')return;
    state.extract=(async()=>{
      try {
        const facts=await retry(()=>extractCandidates(saved.turns),state,()=>state.stored?.sequence===saved.sequence);
        const memory=await memoryFor(record.patientId);
        const result=await memory.saveCandidates(record.intakeId,saved.sequence,facts);
        if(result.accepted)state.metrics.extractions++;
        else state.metrics.stale++;
      }catch{state.metrics.failures++;}
      finally{state.extractedSequence=saved.sequence;state.extract=null;scheduleExtraction(record,state);}
    })();
  }
  function scheduleWrite(record,state) {
    if(state.write||!state.latest||state.latest.sequence<=state.attemptedSequence)return;
    const next=state.latest;
    state.attemptedSequence=next.sequence;
    state.write=(async()=>{
      try {
        const memory=await memoryFor(record.patientId);
        const result=await retry(()=>memory.captureTurns(record.intakeId,next.sequence,next.turns),state,()=>state.latest.sequence===next.sequence);
        if(result.accepted)state.metrics.snapshots++;
        if(result.sequence===next.sequence){state.stored=next;scheduleExtraction(record,state);}
        else state.metrics.stale++;
      }catch{state.metrics.failures++;}
      finally{state.write=null;if(state.latest.sequence>next.sequence)scheduleWrite(record,state);}
    })();
  }
  function capture(record,lines) {
    if(!record.patientId||!record.captureTurns||!Array.isArray(lines))return;
    const state=get(record),turns=normalized(lines);
    if(!turns.length)return;
    const fingerprint=JSON.stringify(turns);
    if(state.latest?.fingerprint===fingerprint)return;
    state.latest={turns,sequence:++state.sequence,fingerprint};
    scheduleWrite(record,state);
  }
  async function flush(record) {
    const state=get(record);
    while(state.write||state.extract)await Promise.allSettled([state.write,state.extract].filter(Boolean));
    return {...state.metrics};
  }
  return {capture,flush,metrics:record=>({...get(record).metrics})};
}

module.exports={createTurnIngestion};
