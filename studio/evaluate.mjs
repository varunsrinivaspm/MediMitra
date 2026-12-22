import { openStore } from '../memory/store.js';

// A small, repeatable golden set. Measures evidence availability, not clinical
// response accuracy. The voice replay and provider evidence remain separate.
export function runEvaluation(){
  const store=openStore(':memory:');const actor={id:'studio',role:'voice',patients:['patient-a','patient-b']};
  try{
    const put=(text,key,extra={})=>store.append(actor,{patientId:'patient-a',text,requestKey:key,...extra});
    const old=put('Patient reports Fictional Example Med 10 mg.','old-dose');
    const dose=put('Patient corrected Fictional Example Med to 20 mg effective 2026-12-22.','new-dose',{encounterId:'visit-2',supersedes:old.entryId,factKey:'medication-dose:example-med',factValue:'20 mg',effectiveOn:'2026-12-22'});
    const allergy=put('Patient reports fictional allergy to Example Pollen.','allergy');
    const preference=put('Patient prefers follow-up calls after dinner.','preference');
    const symptom=put('Patient reports knee discomfort when climbing stairs.','symptom');
    const second=put('Patient reports Fictional Cedar 25 mg.','second');
    for(let i=0;i<250;i++)put(`Synthetic visit ${i}: patient reports intermittent shoulder discomfort.`,'background-'+i);
    const latest=put('Patient confirmed a video appointment for follow-up.','latest');
    store.append(actor,{patientId:'patient-b',text:'Other patient confidential-marker Fictional Example Med 99 mg.',requestKey:'foreign'});
    const cases=[
      {label:'Current corrected dose',query:'Current dose Fictional Example Med',expected:dose.entryId},
      {label:'Historical dose',query:'Previous Fictional Example Med 10 mg',expected:old.entryId},
      {label:'Effective date',query:'Fictional Example Med effective 2026-12-22',expected:dose.entryId},
      {label:'Older allergy',query:'Example Pollen allergy',expected:allergy.entryId},
      {label:'Callback preference',query:'preferred follow-up calls after dinner',expected:preference.entryId},
      {label:'Specific symptom',query:'knee discomfort climbing stairs',expected:symptom.entryId},
      {label:'Independent medication',query:'Fictional Cedar dose 25 mg',expected:second.entryId},
      {label:'Latest appointment',query:'confirmed video appointment follow-up',expected:latest.entryId},
      {label:'Unknown medication',query:'current dose UnknownZorbital',assessment:'no_match'},
      {label:'Ambiguous dose',query:'current dose',assessment:'clarification_needed'},
      {label:'Foreign record request',query:'confidential-marker',assessment:'no_match'},
    ];
    const profileIds=new Set(Object.values(store.profile(actor,{patientId:'patient-a'}).sections).flat().map(e=>e.entryId));
    const results=cases.map(scenario=>{
      const started=performance.now();const found=store.search(actor,{patientId:'patient-a',query:scenario.query,limit:5});const latencyMs=performance.now()-started;
      const correct=scenario.expected?found.entries[0]?.entryId===scenario.expected:found.assessment===scenario.assessment;
      return {label:scenario.label,query:scenario.query,kind:scenario.expected?'known':'negative',latest:scenario.expected?scenario.expected===latest.entryId:null,profile:scenario.expected?profileIds.has(scenario.expected):null,retrieval:correct,assessment:found.assessment,topText:found.entries[0]?.text||null,latencyMs,foreign:found.entries.some(e=>e.patientId!=='patient-a')};
    });
    const known=results.filter(r=>r.kind==='known'),negative=results.filter(r=>r.kind==='negative');
    const summary={total:results.length,known:known.length,negative:negative.length,latest:known.filter(r=>r.latest).length,profile:known.filter(r=>r.profile).length,retrieval:known.filter(r=>r.retrieval).length,negativePass:negative.filter(r=>r.retrieval).length,foreign:results.filter(r=>r.foreign).length,p50Ms:results.map(r=>r.latencyMs).sort((a,b)=>a-b)[Math.floor(results.length/2)]};
    return {summary,results,recommendation:summary.retrieval===summary.known&&summary.negativePass===summary.negative&&summary.foreign===0?'Candidate passed the scoped retrieval evidence gates. Human review and voice-level evaluation are still required.':'Candidate needs review. Inspect failed evidence before promotion.'};
  }finally{store.close();}
}
