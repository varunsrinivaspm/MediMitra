import {performance} from 'node:perf_hooks'
import {openStore} from '../store.js'
import {embedTexts,rankSemantic} from '../semantic.js'

const facts=[
 ['Patient reports intermittent knee discomfort when climbing stairs.','What did I say about going upstairs?'],
 ['Patient reported a fictional allergy to Example Cedar.','What am I allergic to regarding cedar?'],
 ['Patient prefers follow-up calls after dinner.','When do I want someone to ring me?'],
 ['Patient prefers Kannada for conversations.','In which language should we speak?'],
 ['Patient reported a recurring dry cough in the mornings.','What did I mention about coughing early in the day?'],
 ['The patient said they have trouble falling asleep at night.','Did I mention difficulty getting to sleep?'],
 ['Patient reported occasional dizziness when standing up quickly.','What happens when I get up too fast?'],
 ['Patient reported an itchy rash after wearing a fictional wool scarf.','What clothing did I say triggered skin irritation?'],
 ['Patient reports they have not started the fictional exercise plan.','Have I begun the movement routine?'],
 ['Patient requested a reminder on Friday afternoons.','Which weekday and part of the day did I want a reminder?'],
 ['Patient reports taking FictionalAmber 20 mg.','What is my current dose of FictionalAmber?'],
 ['Patient reported their surgery follow-up appointment was moved to January 15, 2027.','When is the rescheduled post-operation visit?'],
]
const negatives=['What dose of Unrecorded Zorbital do I take?','What did I say about a fictional peanut allergy?','Did I mention a passport number?','What is my medication dose?']
const actor={id:'strategy',role:'voice',patients:['eval-a','eval-b']}
const store=openStore(':memory:')
const documents=[]
const add=(patientId,text,key)=>{const entry=store.append(actor,{patientId,text,requestKey:key});documents.push(entry);return entry}
try{
  const targets=facts.map(([text,query],index)=>({query,entryId:add('eval-a',text,'fact-'+index).entryId}))
  for(let index=0;index<120;index++)add('eval-a',`Synthetic background note ${index}: patient said the scheduled clinic appointment was discussed in a routine check-in.`,`background-${index}`)
  for(let index=0;index<facts.length;index++)add('eval-b',facts[index][0].replace('Patient','Other patient'),'other-'+index)
  const profileIds=new Set(Object.values(store.profile(actor,{patientId:'eval-a'}).sections).flat().map(entry=>entry.entryId));
  const indexStart=performance.now();
  for(let offset=0;offset<documents.length;offset+=24){const batch=documents.slice(offset,offset+24);const vectors=await embedTexts(batch.map(document=>document.text));batch.forEach((document,i)=>{document.vector=vectors[i]})}
  const indexMs=performance.now()-indexStart;
  const results=[];
  for(const target of [...targets,...negatives.map(query=>({query,entryId:null}))]){
    const lexicalStart=performance.now();const lexical=store.search(actor,{patientId:'eval-a',query:target.query,limit:15});const lexicalMs=performance.now()-lexicalStart;
    const semanticStart=performance.now();const [vector]=await embedTexts([target.query],{kind:'query'});const semantic=rankSemantic({patientId:'eval-a',queryVector:vector,documents,limit:15});const semanticMs=performance.now()-semanticStart;
    // Ranking is exploratory: never treat the first related text as verified.
    const combined=[...new Set([...lexical.entries.slice(0,3).map(e=>e.entryId),...semantic.slice(0,5).map(e=>e.entryId)])];
    const rank=(ids)=>target.entryId===null?null:ids.indexOf(target.entryId)+1;
    results.push({query:target.query,answerable:target.entryId!==null,profileHit:target.entryId===null?null:profileIds.has(target.entryId),lexicalRank:rank(lexical.entries.map(e=>e.entryId)),lexicalAssessment:lexical.assessment,semanticRank:rank(semantic.map(e=>e.entryId)),combinedRank:rank(combined),semanticTopScore:Number(semantic[0].score.toFixed(4)),lexicalMs:Number(lexicalMs.toFixed(2)),semanticMs:Number(semanticMs.toFixed(2)),foreignSemanticResults:semantic.filter(hit=>documents.find(document=>document.entryId===hit.entryId).patientId!=='eval-a').length});
  }
  const answerable=results.filter(r=>r.answerable),unanswerable=results.filter(r=>!r.answerable);
  const median=values=>values.sort((a,b)=>a-b)[Math.floor((values.length-1)/2)];
  console.log(JSON.stringify({dataset:'Synthetic English paraphrases; retrieval coverage only, not answer accuracy or a medical benchmark',model:'nomic-embed-text:v1.5',records:documents.length,indexMilliseconds:Math.round(indexMs),answerableQueries:answerable.length,profileCoverage:answerable.filter(r=>r.profileHit).length,lexicalTop1:answerable.filter(r=>r.lexicalRank===1).length,lexicalTop5:answerable.filter(r=>r.lexicalRank>0&&r.lexicalRank<=5).length,semanticTop1:answerable.filter(r=>r.semanticRank===1).length,semanticTop5:answerable.filter(r=>r.semanticRank>0&&r.semanticRank<=5).length,combinedTop8:answerable.filter(r=>r.combinedRank>0&&r.combinedRank<=8).length,lexicalP50Ms:median(results.map(r=>r.lexicalMs)),semanticP50Ms:median(results.map(r=>r.semanticMs)),unanswerableQueries:unanswerable.length,unanswerableLexicalAssessments:unanswerable.map(r=>({query:r.query,assessment:r.lexicalAssessment})),unanswerableSemanticScores:unanswerable.map(r=>r.semanticTopScore),foreignSemanticResults:results.reduce((sum,r)=>sum+r.foreignSemanticResults,0),results},null,2));
}finally{store.close()}
