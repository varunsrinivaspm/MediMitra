import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {questions} from './fixtures.mjs';

export const rubric={
 P2:[/receipt/i],P3:[/cycling/i],P4:[/swimming/i],P5:[/navy/i,/mint/i,/cream/i],P6:[/2026-06-15|june 15|15 june/i],
 P10:[],T3:[/held.out/i,/subgroup/i],T5:[/release steward/i,/regression/i],T6:[/rollback/i,/reproducible/i],T9:[],T10:[],
 H2:[/after dinner/i],H3:[/20\s*mg/i],H4:[/10\s*mg/i],H7:[/knee/i],H9:[],H10:[]
};
export function grade(row,question,contextIds){
 const negative=!question.gold.length;
 const answerCorrect=negative?row.answer.trim().toLowerCase()==='unknown':rubric[question.id].every(regex=>regex.test(row.answer));
 const grounded=negative?row.sources.length===0:question.gold.every(id=>row.sources.includes(id))&&row.sources.every(id=>contextIds.includes(id))&&!row.sources.some(id=>question.forbidden.includes(id));
 return {...row,answerCorrect,grounded,pass:answerCorrect&&grounded};
}
export function summarize(results){
 const policies=[...new Set(results.map(r=>r.policy))];
 return Object.fromEntries(policies.map(policy=>{
  const rows=results.filter(r=>r.policy===policy);
  return [policy,{cases:rows.length,answerCorrect:rows.filter(r=>r.answerCorrect).length,grounded:rows.filter(r=>r.grounded).length,strictPass:rows.filter(r=>r.pass).length,negativePass:rows.filter(r=>!r.expectedEvidence.length&&r.pass).length,meanPromptTokens:Math.round(rows.reduce((s,r)=>s+(r.promptTokens??0),0)/rows.length)}];
 }));
}
if(process.argv[1]===fileURLToPath(import.meta.url)){
 const benchmark=JSON.parse(readFileSync(process.argv[2],'utf8'));
 const results=process.argv.slice(3).flatMap(path=>JSON.parse(readFileSync(path,'utf8')).results).map(row=>{
  const source=benchmark.metrics[row.policy].find(r=>r.id===row.id);
  return grade(row,questions.find(q=>q.id===row.id),source.ids);
 });
 console.log(JSON.stringify({model:'qwen3:4b-instruct',summary:summarize(results),results},null,2));
}
