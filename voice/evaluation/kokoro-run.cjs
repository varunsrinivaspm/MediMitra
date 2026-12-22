'use strict';
const fs=require('node:fs');
const path=require('node:path');
const {randomBytes}=require('node:crypto');
const {createRequire}=require('node:module');
const {reviewKnownRecall}=require('./review-transcript.cjs');
const root=path.resolve(__dirname,'../..');
const privateDir=path.resolve(process.env.TTS_WORK_DIR||path.join(root,'voice/.personal-test/tts'));
const clipDir=path.resolve(privateDir,process.env.TTS_CLIPS||'kokoro-clips');
const privateRequire=createRequire(path.join(privateDir,'package.json'));
const {chromium}=privateRequire('playwright');
const sdkPath=path.join(privateDir,'node_modules/@bolna/web-call/dist/bolna-web-call.min.js');const {patientDate}=require(root+'/memory/dates.cjs');const express=require(root+'/voice/node_modules/express');
const testId='tg-'+randomBytes(8).toString('hex');const intakes=new Map();let memory;
let activeAgentId=process.env.BOLNA_INTAKE_AGENT_ID;
const scenario=process.env.TTS_PROXY_DIAGNOSTIC==='1'?'proxy-diagnostic':process.env.TTS_PROXY_RELATED==='1'?'proxy-related':process.env.TTS_MULTI_FACT==='1'?'multi-fact':process.env.TTS_RELATED_CASES==='1'?'related':process.env.TTS_NEGATIVE_CASES==='1'?'negative':'positive';
const clips=['lookup','correct','confirm','recall','unknown','ambiguous','stairs','preference','multi-correct','multi-recall'];
const requiredClips={positive:clips.slice(0,4),negative:clips.slice(4,6),related:clips.slice(6,8),'proxy-related':[...clips.slice(6,8),'unknown'],'proxy-diagnostic':['preference'],'multi-fact':clips.slice(8)}[scenario];
for(const file of [sdkPath,...requiredClips.map(name=>path.join(clipDir,name+'.wav'))])fs.accessSync(file,fs.constants.R_OK);
if(process.argv.includes('--check')){console.log('Kokoro harness assets ready for '+scenario);process.exit(0);}
if(process.env.TTS_LIVE!=='1')throw Error('Set TTS_LIVE=1 to deliberately place synthetic WebRTC calls');
if(!process.env.BOLNA_API_KEY||!process.env.BOLNA_INTAKE_AGENT_ID)throw Error('Private Bolna account configuration missing');
const evidenceDir=path.join(clipDir,'runs');
fs.mkdirSync(evidenceDir,{recursive:true,mode:0o700});
const app=express();app.use(express.json({limit:'16kb'}));
const prefetch=require(root+'/voice/memory-tools.js')(app,{intakes,memoryFor:async()=>memory,now:Date.now});
const proxyMode=['proxy-related','proxy-diagnostic'].includes(scenario);
const proxyPrefetch=proxyMode?require('../memory-prefetch').createMemoryPrefetch({memoryFor:async()=>memory,lookup:require('../memory-search-policy').retrieveMemoryEvidence}):null;
const activePrefetch=proxyPrefetch||prefetch;
const negativeCases=process.env.TTS_NEGATIVE_CASES==='1';
const relatedCases=process.env.TTS_RELATED_CASES==='1';
const captureTurns=process.env.TTS_CAPTURE_TURNS==='1';
const ingestion=require(root+'/voice/turn-ingestion.js').createTurnIngestion({memoryFor:async()=>memory,extractCandidates:require(root+'/voice/local-fact-extraction.js').extractCandidates});
app.get('/sdk.js',(_,res)=>res.sendFile(sdkPath));
app.get('/clips/:name', (req,res)=>{if(!clips.map(name=>name+'.wav').includes(req.params.name))return res.sendStatus(404);res.sendFile(path.join(clipDir,req.params.name));});
app.post('/session',async(req,res)=>{
  try{const intakeId='tts-'+randomBytes(12).toString('hex');const token=randomBytes(24).toString('hex');intakes.set(intakeId,{intakeId,patientId:testId,memoryToken:token,memoryOpenedAt:Date.now(),memoryExpires:Date.now()+180000,captureTurns});const profile=await memory.profile();
  const r=await fetch('https://api.bolna.ai/web-call/session',{method:'POST',signal:AbortSignal.timeout(15000),headers:{Authorization:'Bearer '+process.env.BOLNA_API_KEY,'Content-Type':'application/json'},body:JSON.stringify({agent_id:activeAgentId,user_data:{intake_id:intakeId,memory_session:token,call_date:patientDate(),patient_profile:JSON.stringify(profile.sections),concern:'Fictional synthetic voice memory test',details:'Recall or correct a fictional medication dose if the caller requests it.',language:'en'}})});const data=await r.json();if(!r.ok)console.log('Session mint error',r.status,data.message);else res.cookie('tts_intake',intakeId,{httpOnly:true,sameSite:'strict'});res.status(r.status).json(data);}catch(e){console.log('Session mint failed',e.message);res.sendStatus(503)}
});
app.post('/transcript-event',(req,res)=>{
  const id=(req.headers.cookie||'').match(/(?:^|; *)tts_intake=(tts-[a-f0-9]+)/)?.[1];
  const record=intakes.get(id);const query=req.body?.text;
  if(!record||Date.now()>=record.memoryExpires||typeof query!=='string'||query.length<8||query.length>500)return res.sendStatus(400);
  activePrefetch.prefetch(record,query);res.sendStatus(202);
});
app.post('/turn-snapshot',(req,res)=>{
  const id=(req.headers.cookie||'').match(/(?:^|; *)tts_intake=(tts-[a-f0-9]+)/)?.[1];
  const record=intakes.get(id);if(!record||!record.captureTurns)return res.sendStatus(404);
  ingestion.capture(record,req.body?.lines);res.sendStatus(202);
});
app.post('/turns-flush',async(req,res)=>{
  const id=(req.headers.cookie||'').match(/(?:^|; *)tts_intake=(tts-[a-f0-9]+)/)?.[1];
  const record=intakes.get(id);if(!record||!record.captureTurns)return res.sendStatus(404);
  try{const metrics=await ingestion.flush(record);const snapshot=await memory.readTurns(record.intakeId);res.json({metrics,snapshot});}catch(e){res.status(503).json({error:'turns_unavailable'});}
});
app.get('/prefetch-metrics',(req,res)=>{
  const id=(req.headers.cookie||'').match(/(?:^|; *)tts_intake=(tts-[a-f0-9]+)/)?.[1];
  const record=intakes.get(id);if(!record)return res.sendStatus(404);res.json({...activePrefetch.metrics(record),relatedSearches:record.relatedSearches||0});
});
app.get('/',(_,res)=>res.type('html').send(`<!doctype html><button id="start">Start</button><script src="/sdk.js"></script><script>
window.state='idle';window.error=null;window.lines=[];window.lastVolume=0;
let context, destination, call;
document.getElementById('start').onclick=async()=>{context=new AudioContext();await context.resume();destination=context.createMediaStreamDestination();navigator.mediaDevices.getUserMedia=async()=>new MediaStream(destination.stream.getAudioTracks().map(track=>track.clone()));call=new BolnaWebCall({sessionUrl:'/session',transcript:'interim',audio:{echoCancellation:false,noiseSuppression:false,autoGainControl:false}});window.call=call;call.on('state-change',s=>window.state=s);call.on('error',e=>window.error={code:e.code,message:e.message});call.on('transcript',event=>{window.lines=call.getTranscript();if(${captureTurns}&&!event.interim)fetch('/turn-snapshot',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({lines:window.lines})}).catch(()=>{});const line=window.lines.find(l=>l.id===event.id);if(line?.role==='user'&&line.text?.length>=8){clearTimeout(window.prefetchTimer);window.prefetchTimer=setTimeout(()=>fetch('/transcript-event',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({text:line.text})}).catch(()=>{}),line.interim?250:0);}});call.on('volume-level',v=>{if(v>0.015)window.lastVolume=performance.now()});try{await call.start()}catch(e){window.error={message:e.message}}};
window.playClip=async(name)=>{const b=await fetch('/clips/'+name+'.wav').then(r=>r.arrayBuffer());const buffer=await context.decodeAudioData(b);const src=context.createBufferSource();src.buffer=buffer;src.connect(destination);await new Promise(resolve=>{src.onended=resolve;src.start()});};
</script>`));
async function waitForReply(page,previous,regex){await page.waitForFunction(({previous,pattern})=>window.error||window.state==='ended'||window.lines.slice(previous).some(l=>l.role==='assistant'&&!l.interim&&new RegExp(pattern,'i').test(l.text)),{previous,pattern:regex.source},{timeout:45000});const r=await page.evaluate(()=>({state, error,lines}));if(r.error)throw Error(JSON.stringify(r.error));if(!r.lines.slice(previous).some(l=>l.role==='assistant'&&!l.interim&&regex.test(l.text)))throw Error('expected response missing: '+JSON.stringify(r.lines));return r.lines;}
async function run(browser, steps) {
  const page = await browser.newPage();
  const artifact = path.join(evidenceDir, `${Date.now()}-${scenario}-${randomBytes(4).toString('hex')}.json`);
  const result = {scenario, patientId:testId, steps:[], status:'started'};
  const persist = () => fs.writeFileSync(artifact, JSON.stringify(result,null,2)+'\n',{mode:0o600});
  persist();
  try {
    page.on('pageerror', error => console.log('Browser error',error.message));
    await page.goto('http://127.0.0.1:3105');
    await page.click('#start');
    await page.waitForFunction(()=>window.state==='active'||window.error,{},{timeout:30000});
    const error=await page.evaluate(()=>window.error);
    if(error)throw Error(JSON.stringify(error));
    result.runId=await page.evaluate(()=>window.call.getRunId());
    persist();
    console.log('Web voice call connected',result.runId);
    await page.waitForTimeout(6500);
    for(const [clip,regex] of steps) {
      const step={clip,status:'started'};
      result.steps.push(step);
      const before=await page.evaluate(()=>window.lines.length);
      await page.evaluate(name=>window.playClip(name),clip);
      const started=performance.now();
      const lines=await waitForReply(page,before,regex);
      step.finalMatchingTextWaitMs=Math.max(0,Math.round(performance.now()-started));
      step.status='passed';
      step.lines=lines.slice(before).map(({role,text})=>({role,text}));
      step.reviewWarnings=reviewKnownRecall(clip,step.lines);
      persist();
      console.log('Turn',clip,JSON.stringify(step.lines));
      await page.waitForTimeout(3500);
    }
    result.status=result.steps.some(step=>step.reviewWarnings?.length)?'qualified_pass':'passed';
  } catch(error) {
    result.status='failed';
    result.error=error.message.split('\n')[0];
    const failedStep=result.steps.at(-1);
    if(failedStep?.status==='started'){failedStep.status='failed';failedStep.error=result.error;}
    throw error;
  } finally {
    try {
      const snapshot=await page.evaluate(async captureTurns=>{
        if(!window.call)return {};
        const result={runId:call.getRunId(),lines:call.getTranscript()};
        try{result.prefetch=await fetch('/prefetch-metrics').then(r=>r.json())}catch{}
        try{await call.stop()}catch{}
        if(captureTurns){
          try{
            await fetch('/turn-snapshot',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({lines:result.lines})});
            result.background=await fetch('/turns-flush',{method:'POST'}).then(r=>r.json());
          }catch{}
        }
        return result;
      },captureTurns);
      Object.assign(result,snapshot);
    } catch(error) {
      result.cleanupError=error.message.split('\n')[0];
    } finally {
      persist();
      await page.close();
      console.log('Run evidence:',artifact);
    }
  }
  return result;
}

const patterns={
  ten:/(?:10|ten)\s*(?:mg|milligrams)/i,
  twenty:/(?:20|twenty)\s*(?:mg|milligrams)/i,
  unknown:/(?:could not|couldn't|can't|cannot|no (?:record|memory|information)|not (?:find|have|recorded|see)|don't have|unable to|no information)/i,
  ambiguous:/(?:which|specify|what medication|medication name|could you clarify)/i,
  confirmation:/(?:updated|saved|recorded|remember|confirm(?:ing|ed))/i,
  multi:/(?=.*(?:15|fifteen)\s*(?:mg|milligrams))(?=.*(?:30|thirty)\s*(?:mg|milligrams))/i,
};
async function verifyAccount() {
  const headers={Authorization:'Bearer '+process.env.BOLNA_API_KEY};
  const fetchJson=async url=>{
    const response=await fetch(url,{headers,signal:AbortSignal.timeout(10000)});
    if(!response.ok)throw Error('Bolna test account check failed ('+response.status+')');
    return response.json();
  };
  const me=await fetchJson('https://api.bolna.ai/me');
  if(!process.env.BOLNA_EXPECTED_EMAIL||me.email!==process.env.BOLNA_EXPECTED_EMAIL)throw Error('Unexpected Bolna account');
  const agent=await fetchJson('https://api.bolna.ai/v2/agent/'+encodeURIComponent(process.env.BOLNA_INTAKE_AGENT_ID));
  if(agent.agent_name!=='MediMitra - Personal Memory Test')throw Error('Unexpected test agent');
}
function saveResult(name,result) {
  fs.writeFileSync(path.join(clipDir,name),JSON.stringify(result,null,2)+'\n',{mode:0o600});
}
async function seed() {
  await memory.update('tts-seed','Fictional test record: Patient reported taking Example Med 10 mg on 2026-12-15.','tts-baseline');
  if(scenario==='negative'||scenario==='multi-fact')await memory.update('tts-seed','Fictional test record: Patient reported taking Example Cedar 25 mg.','tts-cedar');
  if(!['related','proxy-related','proxy-diagnostic'].includes(scenario))return;
  await memory.update('tts-seed','Fictional test record: Patient reports intermittent knee discomfort when climbing stairs.','tts-stairs');
  await memory.update('tts-seed','Fictional test record: Patient prefers follow-up calls after dinner.','tts-pref');
  for(let index=0;index<12;index++) {
    await memory.update('tts-seed','Fictional symptom report: Patient reports intermittent shoulder pain after activities, note '+index+'.','tts-pain-'+index);
    await memory.update('tts-seed','Fictional preference report: Patient prefers communication in Kannada, note '+index+'.','tts-lang-'+index);
  }
  for(let attempt=0;attempt<40;attempt++) {
    const result=await memory.related('index warmup');
    if(result.coverage.indexed===result.coverage.total)return;
    await new Promise(resolve=>setTimeout(resolve,750));
  }
  throw Error('Semantic index did not become ready');
}
async function verifyCorrection(name,oldValue,newValue) {
  const stored=await memory.search(name);
  const expectedDate=patientDate();
  const matchesName=entry=>entry.text.toLowerCase().includes(name.toLowerCase());
  const active=stored.entries.filter(entry=>!entry.superseded&&matchesName(entry)&&entry.factValue===newValue);
  if(active.length!==1||!active[0].factKey)throw Error('Expected one structured current '+name+' report with '+newValue);
  if(active[0].effectiveOn!==expectedDate)throw Error('Structured correction lacks current IST date');
  if(!stored.entries.some(entry=>entry.superseded&&matchesName(entry)&&entry.text.includes(oldValue)))throw Error('Original '+name+' record was not superseded');
  return {factKey:active[0].factKey,factValue:active[0].factValue,effectiveOn:active[0].effectiveOn,reaffirmations:(await memory.reaffirmations(active[0].entryId)).reaffirmations.length};
}
async function evaluate(browser) {
  if(scenario==='proxy-diagnostic') {
    const result=await run(browser,[['preference',/(?:after dinner|evening)/i]]);
    saveResult('proxy-diagnostic-live-results.json',result);
    return result.status;
  }
  if(scenario==='proxy-related') {
    const result=await run(browser,[['stairs',/(?:knee.*(?:stairs|climb|upstairs)|(?:stairs|climb|upstairs).*knee)/i],['preference',/(?:after dinner|evening)/i],['unknown',patterns.unknown]]);
    saveResult('proxy-live-results.json',result);
    return result.status;
  }
  if(scenario==='related') {
    const result=await run(browser,[['stairs',/(?:knee.*(?:stairs|climb|upstairs)|(?:stairs|climb|upstairs).*knee)/i],['preference',/(?:after dinner|evening)/i]]);
    saveResult('semantic-live-results.json',result);
    if(result.prefetch.relatedSearches<1)throw Error('Responses passed, but semantic tool execution was not observed');
    return result.status;
  }
  if(scenario==='negative') {
    const result=await run(browser,[['unknown',patterns.unknown],['ambiguous',patterns.ambiguous]]);
    saveResult('negative-live-results.json',result);
    return result.status;
  }
  if(scenario==='multi-fact') {
    const first=await run(browser,[['multi-correct',patterns.multi]]);
    const med=await verifyCorrection('Example Med','10 mg','15 mg');
    const cedar=await verifyCorrection('Example Cedar','25 mg','30 mg');
    if(med.factKey===cedar.factKey)throw Error('Independent facts have the same identity');
    const second=await run(browser,[['multi-recall',patterns.multi]]);
    const status=[first,second].some(call=>call.status==='qualified_pass')?'qualified_pass':'passed';
    saveResult('multi-fact-live-results.json',{status,first,second,med,cedar});
    return status;
  }
  const first=await run(browser,[['lookup',patterns.ten],['correct',patterns.twenty],['confirm',patterns.confirmation]]);
  const correction=await verifyCorrection('Example Med','10 mg','20 mg');
  console.log('Structured correction',correction);
  const second=await run(browser,[['recall',patterns.twenty]]);
  const status=[first,second].some(call=>call.status==='qualified_pass')?'qualified_pass':'passed';
  saveResult('latest-positive-live-results.json',{status,first,second,correction});
  return status;
}
(async()=>{
  await verifyAccount();
  const {memoryClient}=await import(root+'/memory/client.js');
  let isolatedMemory,proxyAgent,server,browser;
  try {
    let memoryUrl='http://127.0.0.1:3103';
    if(['proxy-related','proxy-diagnostic'].includes(scenario)){
      const {createMemoryServer,demoCredentials}=await import(root+'/memory/server.js');
      isolatedMemory=createMemoryServer({path:':memory:',credentials:demoCredentials,semanticEnabled:true});
      await new Promise(resolve=>isolatedMemory.server.listen(0,'127.0.0.1',resolve));
      memoryUrl='http://127.0.0.1:'+isolatedMemory.server.address().port;
    }
    memory=memoryClient({url:memoryUrl,token:'demo-voice-token',patientId:testId});
    await seed();
    if(['proxy-related','proxy-diagnostic'].includes(scenario)){
      const {isolatedProxyAgent}=require('./proxy-live.cjs');
      proxyAgent=await isolatedProxyAgent({privateDir,intakes,memoryFor:async()=>memory,patientId:testId,prefetch:proxyPrefetch});
      activeAgentId=proxyAgent.agentId;
    }
    server=await new Promise((resolve,reject)=>{const listener=app.listen(3105,'127.0.0.1',()=>resolve(listener));listener.once('error',reject)});
    browser=await chromium.launch({...(process.env.TTS_CHROME_PATH?{executablePath:process.env.TTS_CHROME_PATH}:{channel:'chrome'}),headless:true,args:['--autoplay-policy=no-user-gesture-required','--use-fake-ui-for-media-stream','--disable-dev-shm-usage']});
    const status=await evaluate(browser);
    console.log('Scenario outcome:',scenario,status);
    if(status==='qualified_pass')process.exitCode=2;
  } finally {
    await browser?.close();
    if(server)await new Promise(resolve=>server.close(resolve));
    await proxyAgent?.stop();
    if(isolatedMemory){await new Promise(resolve=>isolatedMemory.server.close(resolve));isolatedMemory.close();}
  }
})().catch(error=>{console.error(error.message);process.exitCode=1});
