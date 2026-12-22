'use strict';
const {extractCandidates}=require('../../voice/local-fact-extraction');

// Synthetic code-switched statements, each with a dose and negative allergy
// assertion. This small check measures preservation of explicit evidence.
const cases=[
  {language:'Hindi',dose:'मैं Example Med 20 mg लेता हूँ।',allergy:'मुझे Example Cedar से एलर्जी नहीं है।'},
  {language:'Tamil',dose:'நான் Example Med 20 mg எடுத்துக்கொள்கிறேன்.',allergy:'எனக்கு Example Cedar ஒவ்வாமை இல்லை.'},
  {language:'Telugu',dose:'నేను Example Med 20 mg తీసుకుంటాను.',allergy:'నాకు Example Cedar అలెర్జీ లేదు.'},
  {language:'Kannada',dose:'ನಾನು Example Med 20 mg ತೆಗೆದುಕೊಳ್ಳುತ್ತೇನೆ.',allergy:'ನನಗೆ Example Cedar ಅಲರ್ಜಿ ಇಲ್ಲ.'},
  {language:'Hinglish',dose:'Mera Example Med dose 20 mg hai.',allergy:'Example Cedar se allergy nahi hai.'},
];
const negative=/\b(?:no|not|never|without|nahi|nahin)\b|नहीं|இல்லை|లేదు|ಇಲ್ಲ/iu;
(async()=>{
  const results=[];
  for(const scenario of cases){
    const start=performance.now();
    const text=scenario.dose+' '+scenario.allergy;
    try {
      const facts=await extractCandidates([{id:'1',role:'user',text}]);
      const dose=facts.some(fact=>scenario.dose.includes(fact.quote)&&/Example Med/i.test(fact.text)&&/20\s*mg/i.test(fact.text));
      const allergy=facts.some(fact=>scenario.allergy.includes(fact.quote)&&/Example Cedar/i.test(fact.text)&&negative.test(fact.text));
      const evidence=facts.every(fact=>text.includes(fact.quote));
      results.push({language:scenario.language,dose,allergy,evidence,passed:dose&&allergy&&evidence,latencyMs:Math.round(performance.now()-start),facts});
    } catch(error) {
      results.push({language:scenario.language,passed:false,latencyMs:Math.round(performance.now()-start),error:error.message});
    }
  }
  const times=results.map(result=>result.latencyMs).sort((a,b)=>a-b);
  console.log(JSON.stringify({model:'qwen3:4b-instruct',synthetic:true,total:results.length,passed:results.filter(result=>result.passed).length,p50Ms:times[Math.ceil(times.length*.5)-1],p95Ms:times[Math.ceil(times.length*.95)-1],results},null,2));
})().catch(error=>{console.error(error.message);process.exitCode=1});
