// Evidence-session retrieval on a deterministic subset, not the official QA score.
import {readFileSync} from 'node:fs';
import {performance} from 'node:perf_hooks';
import {embedTexts,rankSemantic} from '../semantic.js';
const dataset=JSON.parse(readFileSync(process.argv[2],'utf8'));
const results=[];
const vectors=new Map();
const stop=new Set(['the','a','to','of','is','in','i','my','do','did','what','when','how','for','and','it','on','was','are','with']);
const terms=text=>new Set((text.toLowerCase().match(/[a-z0-9]+/g)??[]).filter(t=>!stop.has(t)));
function chunks(session,date){
  const raw=session.map(turn=>turn.role+': '+turn.content).join('\n');
  const parts=[];for(let i=0;i<raw.length;i+=2200)parts.push(date+'\n'+raw.slice(i,i+2500));
  return parts;
}
function aggregate(ids,order){const ranked=[];const seen=new Set();for(const id of order){const session=ids.get(id);if(!seen.has(session)){seen.add(session);ranked.push(session);}}return ranked;}
for(const row of dataset){
  const documents=[],mapping=new Map();
  row.haystack_sessions.forEach((session,i)=>{
    const sessionId=row.haystack_session_ids[i];
    chunks(session,row.haystack_dates[i]).forEach((text,j)=>{
      const id=sessionId+':'+j;documents.push({entryId:id,patientId:'scope',text});mapping.set(id,sessionId);
    });
  });
  const unseen=[...new Set(documents.map(d=>d.text))].filter(t=>!vectors.has(t));
  for(let i=0;i<unseen.length;i+=24){
    const batch=unseen.slice(i,i+24);const embeddings=await embedTexts(batch);
    batch.forEach((text,j)=>vectors.set(text,embeddings[j]));
  }
  documents.forEach(d=>d.vector=vectors.get(d.text));
  const q=[...terms(row.question)];const freq=new Map(q.map(t=>[t,documents.filter(d=>terms(d.text).has(t)).length]));
  const lexStart=performance.now();
  const lex=documents.map(d=>({id:d.entryId,score:q.reduce((sum,t)=>sum+(terms(d.text).has(t)?1+Math.log((documents.length+1)/(freq.get(t)+1)):0),0)})).sort((a,b)=>b.score-a.score).map(d=>d.id);
  const lexical=aggregate(mapping,lex);const lexMs=performance.now()-lexStart;
  const semStart=performance.now();const [vector]=await embedTexts([row.question],{kind:'query'});
  // rankSemantic caps a single result set at 25. Rank per session, then merge
  // max-scoring chunks so long sessions cannot monopolize the retrieval budget.
  const grouped=new Map();
  for(const doc of documents){const id=mapping.get(doc.entryId);if(!grouped.has(id))grouped.set(id,[]);grouped.get(id).push(doc);}
  const semantic=[...grouped].map(([id,docs])=>({id,score:rankSemantic({patientId:'scope',queryVector:vector,documents:docs,limit:1})[0].score})).sort((a,b)=>b.score-a.score).map(d=>d.id);
  const semMs=performance.now()-semStart;
  const latest=row.haystack_session_ids.slice().reverse();
  const gold=[...new Set(row.answer_session_ids)];
  const metrics=Object.fromEntries(Object.entries({latest,lexical,semantic}).map(([policy,ids])=>[policy,Object.fromEntries([1,5,10].map(k=>[k,{all:gold.every(id=>ids.slice(0,k).includes(id)),recall:gold.filter(id=>ids.slice(0,k).includes(id)).length/gold.length}]))]));
  results.push({id:row.question_id,category:row.question_type,sessions:row.haystack_sessions.length,chunks:documents.length,goldSessions:gold.length,lexMs,semMs,metrics});
  process.stderr.write(row.question_id+' '+row.question_type+' '+documents.length+' chunks\n');
}
const summary=Object.fromEntries(['latest','lexical','semantic'].map(policy=>[policy,Object.fromEntries([1,5,10].map(k=>[k,{all:results.filter(r=>r.metrics[policy][k].all).length,meanRecall:results.reduce((sum,r)=>sum+r.metrics[policy][k].recall,0)/results.length}]))]));
console.log(JSON.stringify({source:'LongMemEval-S cleaned; deterministic 2 non-abstention questions per category; session evidence retrieval only',sampleCount:results.length,uniqueEmbeddedChunks:vectors.size,summary,results},null,2));
