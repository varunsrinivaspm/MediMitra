import {embedTexts,rankSemantic} from './semantic.js'

const MODEL='nomic-embed-text:v1.5'
const BATCH_SIZE=16
const MAX_PATIENTS=20

export function createSemanticService({store,embed=embedTexts,model=MODEL,log=console}={}) {
  const jobs=new Map()
  let running=false,closed=false
  function schedule(actor,patientId) {
    // Validate scope before queuing, even if the patient already has a job.
    store.semantic.counts(actor,patientId,model)
    if(closed||jobs.has(patientId)||jobs.size>=MAX_PATIENTS)return
    jobs.set(patientId,actor)
    void run()
  }
  async function run() {
    if(running||closed)return
    running=true
    try {
      while(jobs.size&&!closed){
        const [patientId,actor]=jobs.entries().next().value
        try {
          const pending=store.semantic.pending(actor,patientId,model,BATCH_SIZE)
          if(!pending.length){jobs.delete(patientId);continue}
          const vectors=await embed(pending.map(document=>document.text),{kind:'document',model})
          if(closed)break
          store.semantic.put(actor,patientId,model,pending.map((document,index)=>({...document,vector:vectors[index]})))
          // Rotate patients so a long history cannot starve all other jobs.
          jobs.delete(patientId);jobs.set(patientId,actor)
        }catch(error){jobs.delete(patientId);if(!closed)log.warn?.('[memory] local embedding batch failed:',error.message)}
      }
    }finally{running=false}
  }
  async function related(actor,{patientId,query,limit=5}={}) {
    if(typeof query!=='string'||!query.trim()||query.length>500||!Number.isInteger(limit)||limit<1||limit>15)throw Error('Invalid related query')
    const coverage=store.semantic.counts(actor,patientId,model)
    if(coverage.indexed<coverage.total)schedule(actor,patientId)
    if(!coverage.indexed)return {assessment:coverage.total?'indexing':'no_match',entries:[],coverage}
    const [queryVector]=await embed([query],{kind:'query',model})
    const documents=store.semantic.indexed(actor,patientId,model)
    const ranked=rankSemantic({patientId,queryVector,documents,limit})
    const entries=ranked.map(hit=>{const {vector,...entry}=documents.find(document=>document.entryId===hit.entryId);return {...entry,similarity:Number(hit.score.toFixed(4))}})
    return {assessment:'candidate_only',entries,coverage:store.semantic.counts(actor,patientId,model)}
  }
  async function flush(){while(running)await new Promise(resolve=>setTimeout(resolve,20))}
  function close(){closed=true;jobs.clear()}
  return {schedule,related,flush,close}
}
