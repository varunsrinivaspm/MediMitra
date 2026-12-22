import {performance} from 'node:perf_hooks';
import {openStore} from '../store.js';
const actor={id:'scale-test',role:'voice',patients:['synthetic-a','synthetic-b']};
const store=openStore(':memory:');
const patientId='synthetic-a';
try{
  const old=store.append(actor,{patientId,encounterId:'one',requestKey:'old',text:'Patient reports Fictional Maple 10 mg.',factKey:'medication-dose:maple',factValue:'10 mg'});
  const before=store.revision(actor,{patientId}).revision;
  const correct=store.append(actor,{patientId,encounterId:'two',requestKey:'corrected',text:'Patient corrected Fictional Maple to 20 mg.',supersedes:old.entryId,factKey:'medication-dose:maple',factValue:'20 mg'});
  const after=store.revision(actor,{patientId}).revision;
  const foreign=store.append(actor,{patientId:'synthetic-b',requestKey:'foreign',text:'Patient reports Fictional Maple 99 mg.'});
  const report=[];
  let previous=0;
  for(const count of [100,1000,5000,10000]){
    const start=performance.now();
    for(let i=previous;i<count;i++)store.append(actor,{patientId,requestKey:'background-'+i,text:'Synthetic routine follow-up '+i+': patient reports Fictional Cedar symptom and discussed an appointment.'});
    const writeMs=performance.now()-start;
    previous=count;
    const probes=[];
    for(let i=0;i<20;i++){
      const start=performance.now();
      const found=store.search(actor,{patientId,query:'Current dose of Fictional Maple',limit:5});
      probes.push({ms:performance.now()-start,pass:found.entries[0]?.entryId===correct.entryId,foreign:found.entries.some(e=>e.entryId===foreign.entryId)});
    }
    const sorted=probes.map(p=>p.ms).sort((a,b)=>a-b);
    report.push({backgroundRecords:count,appendBatchMs:Math.round(writeMs),p50Ms:Math.round(sorted[10]*100)/100,p95Ms:Math.round(sorted[18]*100)/100,top1Pass:probes.filter(p=>p.pass).length,foreignHits:probes.filter(p=>p.foreign).length,profileChars:JSON.stringify(store.profile(actor,{patientId})).length});
  }
  console.log(JSON.stringify({description:'Local in-process SQLite row scan, synthetic repeated background notes and identical queries; no network or generation latency',cacheRevisionChanged:after>before,report},null,2));
}finally{store.close();}
