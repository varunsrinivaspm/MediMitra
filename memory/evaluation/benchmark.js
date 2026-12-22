import {performance} from 'node:perf_hooks'
import {openStore} from '../store.js'

const store = openStore(':memory:')
const actor = {id:'evaluation',role:'voice',patients:['eval-a','eval-b']}
function add(patientId, text, requestKey, supersedes) {
  return store.append(actor,{patientId,text,requestKey,supersedes})
}
const scenarios = []
try {
  // Artificially named medicines ensure the benchmark does not provide advice.
  const medications = ['FictionalAmber','FictionalBirch','FictionalCedar','FictionalDawn','FictionalElm','FictionalFern','FictionalGrove','FictionalHazel','FictionalIris','FictionalJuniper']
  for (const [index,name] of medications.entries()) {
    const original = add('eval-a',`Patient reported taking ${name} ${index+10} mg from 2026-01-15.`,`old-${index}`)
    const corrected = add('eval-a',`Patient corrected current ${name} dose to ${index+30} mg effective 2026-12-22 IST.`,`new-${index}`,original.entryId)
    add('eval-b',`Unrelated patient reports ${name} ${index+80} mg.`,`other-${index}`)
    scenarios.push({type:'current',query:`Current dose of ${name}`,expected:corrected.entryId})
    scenarios.push({type:'history',query:`Previous ${name} dose ${index+10} mg in January`,expected:original.entryId})
    scenarios.push({type:'date',query:`${name} change effective 2026-12-22`,expected:corrected.entryId})
  }
  const allergy = add('eval-a','Patient reported an allergy to synthetic ExampleAllergen.','allergy')
  const preference = add('eval-a','Patient prefers evening follow-up calls.','preference')
  scenarios.push({type:'allergy',query:'ExampleAllergen allergy',expected:allergy.entryId})
  scenarios.push({type:'preference',query:'preferred evening calls',expected:preference.entryId})
  for (let i=0;i<1000;i++) add('eval-a',`Synthetic symptom report ${i}, patient reports knee discomfort on stairs in visit ${i}.`,`background-${i}`)
  const results = []
  for (const scenario of scenarios) {
    const start = performance.now()
    const hits = store.search(actor,{patientId:'eval-a',query:scenario.query,limit:15}).entries
    const elapsed = performance.now()-start
    const rank = hits.findIndex(e=>e.entryId===scenario.expected)+1
    results.push({...scenario,rank,latencyMs:elapsed,foreignEntries:hits.filter(e=>e.patientId!=='eval-a').length})
  }
  const sorted = results.map(r=>r.latencyMs).sort((a,b)=>a-b)
  const profile = store.profile(actor,{patientId:'eval-a'})
  const negativeScenarios = [
    ...Array.from({length:10},(_,index)=>({query:`Current dose of Unrecorded Zorbital${index}`,expected:'no_match'})),
    {query:'Current dose',expected:'clarification_needed'},
    {query:'What did I report?',expected:'clarification_needed'},
  ];
  const negativeResults=negativeScenarios.map(({query,expected})=>{
    const result=store.search(actor,{patientId:'eval-a',query});
    return {query,expected,actual:result.assessment,entryCount:result.entries.length};
  });
  const report = {
    dataset: 'synthetic, exact and lightly paraphrased clinical-memory queries; not a clinical benchmark',
    records: 1032,
    queries: results.length,
    top1: results.filter(r=>r.rank===1).length,
    top3: results.filter(r=>r.rank>0&&r.rank<=3).length,
    p50Ms: Number(sorted[Math.floor((sorted.length-1)*.5)].toFixed(2)),
    p95Ms: Number(sorted[Math.floor((sorted.length-1)*.95)].toFixed(2)),
    foreignEntries: results.reduce((sum,r)=>sum+r.foreignEntries,0),
    negativeQueries: negativeResults.length,
    negativePasses: negativeResults.filter(result=>result.actual===result.expected).length,
    negativeFailures: negativeResults.filter(result=>result.actual!==result.expected),
    profileBytes: Buffer.byteLength(JSON.stringify(profile.sections)),
    olderAllergyRetained: profile.sections.allergies.some(e=>e.entryId===allergy.entryId),
    failedTop1: results.filter(r=>r.rank!==1).map(({type,query,rank})=>({type,query,rank})),
  }
  console.log(JSON.stringify(report,null,2))
} finally {store.close()}
