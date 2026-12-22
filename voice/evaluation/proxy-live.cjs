'use strict';
const fs=require('node:fs');
const path=require('node:path');
const {randomBytes}=require('node:crypto');
const {spawn,execFile}=require('node:child_process');
const {promisify}=require('node:util');
const {isIP}=require('node:net');
const https=require('node:https');
const express=require('../node_modules/express');
const {memoryCompletionProxy,sameSecret}=require('./memory-llm-proxy.cjs');

// Quick-tunnel DNS propagation can lag on the system resolver. Verify the
// public address using a public resolver and keep normal HTTPS host validation.
async function probePublicModel(url,key){
  const hostname=new URL(url).hostname;
  const answers=await Promise.allSettled(['1.1.1.1','8.8.8.8'].map(resolver=>promisify(execFile)('dig',['+short','+time=2','+tries=1','@'+resolver,hostname,'A'],{timeout:4000})));
  const addresses=[...new Set(answers.flatMap(answer=>answer.status==='fulfilled'?answer.value.stdout.split(/\s+/).filter(address=>isIP(address)===4):[]))];
  if(!addresses.length)throw Error('No public tunnel address');
  return new Promise((resolve,reject)=>{
    const request=https.get(url,{headers:{Authorization:'Bearer '+key},lookup:(_hostname,options,callback)=>options.all?callback(null,addresses.map(address=>({address,family:4}))):callback(null,addresses[0],4),timeout:3000},response=>{response.resume();resolve(response.statusCode)});
    request.once('error',reject);request.once('timeout',()=>request.destroy(Error('Tunnel probe timeout')));
  });
}

async function isolatedProxyAgent({privateDir,intakes,memoryFor,patientId,prefetch}) {
  const marker=randomBytes(5).toString('hex');
  const modelName='medimitra-memory-local-'+marker;
  const key=randomBytes(32).toString('hex');
  const previousFile=process.env.TTS_PROXY_REUSE_FILE;
  const previous=previousFile?JSON.parse(fs.readFileSync(path.resolve(privateDir,previousFile),'utf8')):null;
  const agentName=previous?.agentName||'MediMitra - Read-only Memory Proxy Test '+marker;
  if(previous&&(!previous.agentId||!agentName.startsWith('MediMitra - Read-only Memory Proxy Test ')))throw Error('Invalid proxy agent reuse evidence');
  const file=path.join(privateDir,'proxy-live-resource-'+marker+'.json');
  const evidence={agentName,modelName,requests:[],diagnostics:[],createdAt:new Date().toISOString()};
  const persist=()=>fs.writeFileSync(file,JSON.stringify(evidence,null,2)+'\n',{mode:0o600});
  persist();
  const headers={Authorization:'Bearer '+process.env.BOLNA_API_KEY,'Content-Type':'application/json'};
  async function request(method,pathname,body){
    const response=await fetch('https://api.bolna.ai'+pathname,{method,headers,signal:AbortSignal.timeout(15000),...(body?{body:JSON.stringify(body)}:{})});
    const data=await response.json().catch(()=>({}));
    if(!response.ok)throw Error(`${method} ${pathname} failed (${response.status}): ${String(data.message||data.detail||'').replaceAll(key,'[redacted]').replaceAll(process.env.BOLNA_API_KEY,'[redacted]').slice(0,200)}`);
    return data;
  }
  const app=express();app.use(express.json({limit:'64kb'}));
  const proxy=memoryCompletionProxy({apiKey:key,memoryFor,
    ...(prefetch?{searchFor:({intakeId,query})=>prefetch.search(intakes.get(intakeId),query)}:{}),
    resolveSession:(id,token)=>{
      const record=intakes.get(id);
      return record?.patientId===patientId&&Date.now()<record.memoryExpires&&sameSecret(token,record.memoryToken)?patientId:null;
    },onTiming:result=>{evidence.requests.push(result);persist();},onDiagnostic:result=>{
      if(evidence.diagnostics.length<10){evidence.diagnostics.push(result);persist();}
    }});
  app.get('/v1/models',(req,res)=>{
    if(!sameSecret(req.headers.authorization,'Bearer '+key))return res.status(401).json({error:'unauthorized'});
    res.json({object:'list',data:[{id:modelName,object:'model',owned_by:'local-test'}]});
  });
  app.post('/v1/chat/completions',(req,res)=>{
    const started=performance.now();
    evidence.lastRequestShape={stream:req.body?.stream,roles:req.body?.messages?.map(message=>message.role),systemMarkerPresent:req.body?.messages?.some(message=>message.role==='system'&&typeof message.content==='string'&&message.content.includes('[medimitra-session:')),contentTypes:req.body?.messages?.map(message=>typeof message.content)};
    res.on('finish',()=>{
      evidence.lastHttp={status:res.statusCode,ms:performance.now()-started};
      persist();
    });
    return proxy(req,res);
  });
  const server=await new Promise((resolve,reject)=>{const listener=app.listen(0,'127.0.0.1',()=>resolve(listener));listener.once('error',reject)});
  let tunnel;
  async function stop(){
    tunnel?.kill('SIGTERM');
    await new Promise(resolve=>server.close(resolve));
    evidence.stoppedAt=new Date().toISOString();persist();
  }
  try{
    const cloudflared=path.join(privateDir,'..','cloudflared');
    tunnel=spawn(cloudflared,['tunnel','--url','http://127.0.0.1:'+server.address().port,'--no-autoupdate','--protocol','http2'],{stdio:['ignore','pipe','pipe']});
    const origin=await new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>reject(Error('Proxy tunnel timeout')),60000);
      const parse=buffer=>{
        fs.appendFileSync(file.replace('.json','.tunnel.log'),buffer,{mode:0o600});
        const match=buffer.toString().match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/);
        if(match){clearTimeout(timer);resolve(match[0]);}
      };
      tunnel.stderr.on('data',parse);tunnel.stdout.on('data',parse);
      tunnel.once('error',error=>{clearTimeout(timer);reject(error)});
      tunnel.once('exit',()=>{clearTimeout(timer);reject(Error('Proxy tunnel terminated'))});
    });
    const baseUrl=origin+'/v1';
    for(let attempt=0;attempt<60;attempt++){
      try{
        const status=await probePublicModel(baseUrl+'/models',key);
        if(status===200)break;
        evidence.tunnelProbe={status,attempt:attempt+1};persist();
      }catch(error){evidence.tunnelProbe={error:error.cause?.code||error.name,attempt:attempt+1};persist();}
      if(attempt===59)throw Error('Proxy tunnel models endpoint not reachable');
      await new Promise(resolve=>setTimeout(resolve,1000));
    }
    if(previous){
      const existing=await request('GET','/v2/agent/'+encodeURIComponent(previous.agentId));
      if(existing.agent_name!==agentName)throw Error('Proxy agent reuse identity mismatch');
    }
    const registered=await request('POST','/user/model/custom',{custom_model_name:modelName,custom_model_url:baseUrl,custom_model_key:key,custom_model_family:'qwen'});
    evidence.modelRegistration={status:'created',id:registered.id||registered.model_id||registered.custom_model_id||null};persist();
    const config=JSON.parse(fs.readFileSync(path.join(privateDir,'..','agent-config.json'),'utf8'));
    config.agent_config.agent_name=agentName;
    config.agent_config.agent_welcome_message='Hello, this is the synthetic MediMitra read-only memory test. Ask me about a past report.';
    config.agent_config.call_summary_enabled=false;
    const task=config.agent_config.tasks[0];
    if(process.env.TTS_PROXY_ENDPOINTING_MS){
      const endpointing=Number(process.env.TTS_PROXY_ENDPOINTING_MS);
      if(!Number.isInteger(endpointing)||endpointing<250||endpointing>700)throw Error('Invalid synthetic endpointing experiment');
      task.tools_config.transcriber.endpointing=endpointing;
    }
    evidence.endpointingMs=task.tools_config.transcriber.endpointing;
    task.tools_config.llm_agent.llm_config={provider:'custom',model:modelName,base_url:baseUrl,family:'qwen',max_tokens:150,temperature:0.0};
    delete task.tools_config.api_tools;
    config.agent_prompts.task_1.system_prompt='You are the synthetic read-only MediMitra memory test assistant. Answer briefly, directly and only from the patient-reported evidence supplied by the memory proxy. If the evidence does not answer the question, say so. Never claim to save or change anything. [medimitra-session:{intake_id}:{memory_session}]';
    const created=previous?await request('PUT','/v2/agent/'+encodeURIComponent(previous.agentId),config):await request('POST','/v2/agent',config);
    const agentId=previous?.agentId||created.agent_id||created.id;
    if(!agentId)throw Error('Agent created without a returned ID');
    evidence.agentId=agentId;persist();
    const agent=await request('GET','/v2/agent/'+encodeURIComponent(agentId));
    if(agent.agent_name!==agentName)throw Error('New agent identity mismatch');
    const modelList=await request('GET','/user/model/custom');
    const models=Array.isArray(modelList)?modelList:Object.values(modelList).find(Array.isArray)||[];
    const current=models.find(model=>model.model===modelName||model.display_name===modelName);
    if(current?.id)evidence.modelRegistration.id=current.id;
    // Only retire our previous temporary integration after verifying that the
    // same dedicated test agent has switched to the new model.
    if(previous&&previous.modelName!==modelName){
      const old=models.find(model=>model.model===previous.modelName||model.display_name===previous.modelName);
      if(old?.id&&previous.modelName.startsWith('medimitra-memory-local-')){
        try{await request('DELETE','/user/model/custom/'+encodeURIComponent(old.id));evidence.retiredPreviousModel=true;}catch(error){evidence.previousModelCleanupError=error.message;}
      }
    }
    persist();
    return {agentId,stop,evidence};
  }catch(error){evidence.error=error.message;persist();await stop();throw error;}
}
module.exports={isolatedProxyAgent};
