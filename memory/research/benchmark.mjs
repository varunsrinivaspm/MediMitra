import {performance} from 'node:perf_hooks';
import {embedTexts,rankSemantic} from '../semantic.js';
import {notes,access,questions} from './fixtures.mjs';

const topK=4;
const byId=new Map(notes.map(n=>[n.id,n]));
const tokens=text=>new Set(text.toLowerCase().match(/[a-z0-9]+/g)??[]);
const terms=new Set(['the','a','an','what','when','who','where','is','are','does','did','i','my','of','for','to','in','with','on','and','how','do','should','that','they','was']);
function lexical(rows,query){
  const q=[...tokens(query)].filter(t=>!terms.has(t));
  const counts=new Map(q.map(t=>[t,rows.filter(r=>tokens(r.text).has(t)).length]));
  return rows.map(r=>({id:r.id,score:q.reduce((sum,t)=>sum+(tokens(r.text).has(t)?1+Math.log((rows.length+1)/(counts.get(t)+1)):0),0)}))
    .filter(r=>r.score>0).sort((a,b)=>b.score-a.score).map(r=>r.id);
}
function fuse(...lists){
  const scores=new Map();
  for(const list of lists)list.forEach((id,i)=>scores.set(id,(scores.get(id)??0)+1/(10+i)));
  return [...scores].sort((a,b)=>b[1]-a[1]).map(([id])=>id);
}
function expand(ranked,allowed){
  const allowedIds=new Set(allowed.map(n=>n.id));const ids=[];
  for(const id of ranked){if(!allowedIds.has(id))continue;ids.push(id);for(const link of byId.get(id).links)if(allowedIds.has(link))ids.push(link);}
  return [...new Set(ids)];
}
function lifecycle(ids,rows,question){
  // Current phrasing is an explicit signal; temporal and history queries keep prior evidence.
  if(!/\b(current|currently|latest|now)\b/i.test(question))return ids;
  const obsolete=new Set(rows.map(r=>r.supersedes).filter(Boolean));
  return ids.filter(id=>!obsolete.has(id));
}
const policyNames=['latest','markdown-lexical','semantic','hybrid','semantic+lifecycle','graph+lifecycle','full-history'];
const metrics=Object.fromEntries(policyNames.map(name=>[name,[]]));
const budgetSweep=Object.fromEntries([1,2,4,8].map(k=>[k,{semantic:[],graph:[]}]));
const indexStart=performance.now();
const documents=[];
for(let i=0;i<notes.length;i+=24){
  const batch=notes.slice(i,i+24);const embeddings=await embedTexts(batch.map(n=>n.text));
  batch.forEach((n,j)=>documents.push({...n,entryId:n.id,patientId:n.scope,vector:embeddings[j]}));
}
const indexMs=performance.now()-indexStart;
for(const test of questions){
  const rows=notes.filter(n=>access[test.actor].includes(n.scope));
  const start=performance.now();const lex=lexical(rows,test.question);const lexicalMs=performance.now()-start;
  const semanticStart=performance.now();const [vec]=await embedTexts([test.question],{kind:'query'});
  // Use the real Nomic ranking helper on the already authorized view.
  const ranked=rankSemantic({patientId:'authorized',queryVector:vec,documents:documents.filter(d=>access[test.actor].includes(d.scope)).map(d=>({...d,patientId:'authorized'})),limit:25});
  const sem=ranked.map(r=>r.entryId),semanticMs=performance.now()-semanticStart;
  const hybridStart=performance.now();const hybrid=fuse(lex.slice(0,12),sem.slice(0,12));const hybridMs=semanticMs+lexicalMs+performance.now()-hybridStart;
  const graphStart=performance.now();const graph=expand(lifecycle(hybrid,rows,test.question),rows);const graphMs=hybridMs+performance.now()-graphStart;
  for(const [k,values] of Object.entries(budgetSweep)){
    if(!test.gold.length)continue;
    values.semantic.push(test.gold.every(id=>sem.slice(0,Number(k)).includes(id)));
    values.graph.push(test.gold.every(id=>graph.slice(0,Number(k)).includes(id)));
  }
  const selections={
    latest:[rows.slice().sort((a,b)=>b.date.localeCompare(a.date)).map(n=>n.id).slice(0,topK),0],
    'markdown-lexical':[lex.slice(0,topK),lexicalMs],
    semantic:[sem.slice(0,topK),semanticMs],
    hybrid:[hybrid.slice(0,topK),hybridMs],
    'semantic+lifecycle':[lifecycle(sem,rows,test.question).slice(0,topK),semanticMs],
    'graph+lifecycle':[graph.slice(0,topK),graphMs],
    'full-history':[rows.map(n=>n.id),0],
  };
  for(const [name,[ids,ms]] of Object.entries(selections)){
    const hits=test.gold.filter(id=>ids.includes(id)).length;
    metrics[name].push({id:test.id,kind:test.kind,actor:test.actor,question:test.question,gold:test.gold,ids,allEvidence:test.gold.length?hits===test.gold.length:null,recall:test.gold.length?hits/test.gold.length:null,obsolete:test.forbidden.some(id=>ids.includes(id)),leakage:ids.filter(id=>!access[test.actor].includes(byId.get(id).scope)).length,contextChars:ids.reduce((sum,id)=>sum+byId.get(id).text.length,0),candidateCount:ids.length,ms});
  }
}
const mean=xs=>xs.reduce((a,b)=>a+b,0)/xs.length;
const round=n=>Math.round(n*100)/100;
const summarize=rows=>{const known=rows.filter(r=>r.allEvidence!==null);return {known:known.length,allEvidence:known.filter(r=>r.allEvidence).length,meanRecall:round(mean(known.map(r=>r.recall))),obsoleteContexts:rows.filter(r=>r.obsolete).length,leakedRecords:rows.reduce((s,r)=>s+r.leakage,0),negativeCandidateContexts:rows.filter(r=>r.allEvidence===null&&r.candidateCount>0).length,meanContextChars:Math.round(mean(rows.map(r=>r.contextChars))),p50MeasuredLookupMs:round(rows.map(r=>r.ms).sort((a,b)=>a-b)[Math.floor(rows.length/2)])};};
console.log(JSON.stringify({description:'Synthetic evidence retrieval experiment, not answer accuracy; negative candidate contexts require downstream abstention',recordCount:notes.length,queries:questions.length,topK,budgetSweep:Object.fromEntries(Object.entries(budgetSweep).map(([k,v])=>[k,Object.fromEntries(Object.entries(v).map(([name,hits])=>[name,{allEvidence:hits.filter(Boolean).length,known:hits.length}]))])),indexMs:Math.round(indexMs),summary:Object.fromEntries(Object.entries(metrics).map(([name,rows])=>[name,summarize(rows)])),byCategory:Object.fromEntries(Object.entries(metrics).map(([name,rows])=>[name,Object.fromEntries([...new Set(rows.map(r=>r.kind))].map(kind=>[kind,summarize(rows.filter(r=>r.kind===kind))]))])),metrics},null,2));
