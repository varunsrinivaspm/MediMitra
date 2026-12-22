'use strict';
const {performance}=require('node:perf_hooks');
const {extractCandidates}=require('../../voice/local-fact-extraction');

const scenarios=[
  {id:'multi-fact',turns:[{id:'1',role:'user',text:'I take Example Med 10 mg every morning. I have a fictional allergy to Example Cedar.'}],expected:[/10\s*(?:mg|milligrams)/i,/morning/i,/allerg.*Example Cedar/i]},
  {id:'correction',turns:[{id:'1',role:'user',text:'I used to take Example Med 10 mg.'},{id:'2',role:'assistant',text:'Is that still correct?'},{id:'3',role:'user',text:'Correction: I take Example Med 20 mg now.'}],expected:[/10\s*(?:mg|milligrams)/i,/20\s*(?:mg|milligrams)/i]},
  {id:'question-only',turns:[{id:'1',role:'user',text:'What is my Example Med dose? Can you tell me?'},{id:'2',role:'assistant',text:'Perhaps 99 mg.'}],expected:[],forbidden:[/99|perhaps/i]},
  {id:'unconfirmed',turns:[{id:'1',role:'assistant',text:'You take Example Med 99 mg.'},{id:'2',role:'user',text:'No, I do not know my medication dose.'}],expected:[/(?:not know|unknown|uncertain)/i],forbidden:[/99/i]},
  {id:'negation-preference',turns:[{id:'1',role:'user',text:'No known allergy to Example Pollen. I prefer evening follow-up calls.'}],expected:[/(?:no known allergy|not allergic|no allergy)/i,/evening/i]},
  {id:'noisy-correction',turns:[{id:'1',role:'user',text:'Actually no, not 50, 15 milligrams for Example Med.'}],expected:[/15\s*(?:mg|milligrams)/i],forbidden:[/\b(?:takes|dose is|current dose is)\s*50\b/i]},
];

(async()=>{
  const results=[];
  for(const scenario of scenarios){
    const start=performance.now();
    try{
      const candidates=await extractCandidates(scenario.turns);
      const elapsed=performance.now()-start;
      const combined=candidates.map(fact=>fact.text).join(' | ');
      const matched=scenario.expected.map(pattern=>pattern.test(combined));
      const forbidden=(scenario.forbidden||[]).some(pattern=>pattern.test(combined));
      const passed=matched.every(Boolean)&&!forbidden&&(scenario.id!=='question-only'||candidates.length===0);
      results.push({id:scenario.id,passed,matches:matched,forbidden,latencyMs:Math.round(elapsed),candidates});
    }catch(error){results.push({id:scenario.id,passed:false,latencyMs:Math.round(performance.now()-start),error:error.message});}
  }
  const times=results.map(r=>r.latencyMs).sort((a,b)=>a-b);
  console.log(JSON.stringify({model:'qwen3:4b-instruct',synthetic:true,total:results.length,passed:results.filter(r=>r.passed).length,p50Ms:times[Math.floor((times.length-1)*.5)],p95Ms:times[Math.ceil(times.length*.95)-1],results},null,2));
})().catch(error=>{console.error(error.message);process.exitCode=1});
