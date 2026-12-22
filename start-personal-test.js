'use strict';

const {spawn} = require('node:child_process');
const {createServer, request} = require('node:http');
const {readFileSync, writeFileSync, mkdirSync} = require('node:fs');
const {parseEnv} = require('node:util');
const path = require('node:path');

const root = __dirname;
const privateDir = path.join(root, 'voice', '.personal-test');
const stateDir = path.join(privateDir, 'state');
const voiceEnv = parseEnv(readFileSync(path.join(root, 'voice', '.env.personal'), 'utf8'));
const telegramEnv = parseEnv(readFileSync(path.join(root, 'web', '.env'), 'utf8'));
const agentConfigPath = path.join(privateDir, 'agent-config.json');
const headers = {Authorization: 'Bearer ' + voiceEnv.BOLNA_API_KEY, 'Content-Type': 'application/json'};
const ports = {web:3100, voice:3101, clinic:3102, memory:3103, gateway:3104, tts:3105};
const children = [];
let gateway;
let stopping = false;

function stop(code = 0) {
  if (stopping) return;
  stopping = true;
  gateway?.close();
  for (const child of children) child.kill('SIGTERM');
  process.exitCode = code;
}

function child(name, executable, args, env, cwd = root, pipe = false) {
  const processChild = spawn(executable, args, {cwd, env, stdio: pipe ? ['ignore','pipe','pipe'] : 'inherit'});
  children.push(processChild);
  processChild.on('error', error => { console.error(`[${name}] ${error.message}`); stop(1); });
  processChild.on('exit', code => { if (!stopping) {console.error(`[${name}] stopped (${code})`);stop(1);} });
  return processChild;
}

async function ready(port) {
  for (let attempt = 0; attempt < 50; attempt++) {
    if (stopping) throw Error('Lab stopped during startup');
    try {
      const response = await fetch(`http://127.0.0.1:${port}/health`, {signal:AbortSignal.timeout(500)});
      if (response.ok) return;
    } catch {}
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw Error(`Service on port ${port} did not become ready`);
}

function startGateway() {
  const paths = new Set(['/tools/search-memory','/tools/save-memory','/tools/related-memory']);
  gateway = createServer(async (req,res) => {
    if (req.method !== 'POST' || !paths.has(req.url)) {res.writeHead(404);return res.end();}
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > 16384) {res.writeHead(413);return res.end();}
      chunks.push(chunk);
    }
    const body = Buffer.concat(chunks);
    let input;
    try {input=JSON.parse(body);} catch {res.writeHead(400);return res.end();}
    const port = String(input.intake_id || '').startsWith('tts-') ? ports.tts : ports.voice;
    const upstream = request({hostname:'127.0.0.1',port,path:req.url,method:'POST',headers:{'content-type':'application/json'}}, response => {
      res.writeHead(response.statusCode, {'content-type':'application/json'});response.pipe(res);
    });
    upstream.on('error',()=>{res.writeHead(503);res.end();});
    upstream.end(body);
  });
  return new Promise((resolve,reject) => {gateway.once('error',reject);gateway.listen(ports.gateway,'127.0.0.1',resolve);});
}

function tunnelOrigin() {
  const tunnel = child('tunnel', path.join(privateDir,'cloudflared'), ['tunnel','--url',`http://127.0.0.1:${ports.gateway}`,'--no-autoupdate'],process.env,root,true);
  return new Promise((resolve,reject) => {
    const timer=setTimeout(()=>reject(Error('Tunnel creation timed out')),60000);
    function onOutput(data) {
      const output=data.toString();
      const match=output.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/);
      if (match) {clearTimeout(timer);resolve(match[0]);}
    }
    tunnel.stdout.on('data', onOutput);
    tunnel.stderr.on('data', onOutput);
    tunnel.once('exit',()=>{clearTimeout(timer);reject(Error('Tunnel stopped before becoming available'));});
  });
}

async function updateAgent(origin) {
  const response=await fetch('https://api.bolna.ai/me',{headers,signal:AbortSignal.timeout(10000)});
  const me=await response.json();
  if (!response.ok || me.email!==voiceEnv.BOLNA_EXPECTED_EMAIL) throw Error('Personal Bolna account verification failed');
  const config=JSON.parse(readFileSync(agentConfigPath,'utf8'));
  if (config.agent_config.agent_name !== 'MediMitra - Personal Memory Test') throw Error('Unexpected agent configuration');
  const agentUrl='https://api.bolna.ai/v2/agent/'+encodeURIComponent(voiceEnv.BOLNA_INTAKE_AGENT_ID);
  const existingResponse=await fetch(agentUrl,{headers,signal:AbortSignal.timeout(10000)});
  const existing=await existingResponse.json();
  if (!existingResponse.ok || existing.agent_name!==config.agent_config.agent_name) throw Error('Personal test agent verification failed');
  const tools=config.agent_config.tasks[0].tools_config.api_tools.tools_params;
  for (const name of ['search_memory','save_memory','related_memory'].filter(name=>tools[name])) {
    const endpoint=new URL(tools[name].url);
    tools[name].url=origin + endpoint.pathname;
  }
  const updated=await fetch(agentUrl,{method:'PUT',headers,body:JSON.stringify(config),signal:AbortSignal.timeout(10000)});
  if (!updated.ok) throw Error(`Bolna test agent update failed (${updated.status})`);
  writeFileSync(agentConfigPath,JSON.stringify(config,null,2)+'\n',{mode:0o600});
}

process.on('SIGINT',()=>stop());
process.on('SIGTERM',()=>stop());
(async()=>{
  if (!voiceEnv.BOLNA_API_KEY || !voiceEnv.BOLNA_EXPECTED_EMAIL || !voiceEnv.BOLNA_INTAKE_AGENT_ID || !telegramEnv.TELEGRAM_BOT_TOKEN || !telegramEnv.TELEGRAM_ALLOWED_CHAT_ID) throw Error('Personal test credentials and Telegram allowlist are required');
  mkdirSync(stateDir,{recursive:true,mode:0o700});
  const shared={...process.env,MEMORY_URL:`http://127.0.0.1:${ports.memory}`,MEMORY_PATIENT_ID:'demo-patient',VOICE_URL:`http://127.0.0.1:${ports.voice}`,CLINIC_URL:`http://127.0.0.1:${ports.clinic}`};
  child('memory',process.execPath,['server.js'],{...shared,DEMO_MEMORY:'1',MEMORY_SEMANTIC:'1',MEMORY_CREDENTIALS_FILE:'',MEMORY_PORT:String(ports.memory),MEMORY_DB:path.join(stateDir,'memory.sqlite')},path.join(root,'memory'));
  await ready(ports.memory);
  child('voice',process.execPath,['server.js'],{...shared,...voiceEnv,VOICE_MODE:'mock',CAL_API_KEY:'',CAL_CALLBACK_EVENT_ID:'',CLINIC_URL:shared.CLINIC_URL,PORT:String(ports.voice),VOICE_MEMORY:'1',VOICE_INTAKE_STATE_FILE:path.join(stateDir,'intakes.json'),MEMORY_TOKEN:'demo-voice-token'},path.join(root,'voice'));
  await ready(ports.voice);
  child('clinic',process.execPath,['server.js'],{...shared,CALENDAR_MODE:'mock',CLINIC_PORT:String(ports.clinic),MEMORY_TOKEN:'demo-intake-token',DEMO_REVIEW_PREVIEWS:'0'},path.join(root,'clinic'));
  await ready(ports.clinic);
  child('telegram',process.execPath,['server.js'],{...shared,...telegramEnv,PORT:String(ports.web),FIXTURES:'none',CLINIC_URL:shared.CLINIC_URL,VOICE_URL:`http://127.0.0.1:${ports.voice}`,TELEGRAM_MEMORY_TOKEN:'demo-telegram-token',MEMORY_TOKEN:'demo-telegram-token',DOCTOR_TELEGRAM_IDS:'',HANDOFFS_FILE:path.join(stateDir,'handoffs.json'),UPLOAD_DIR:path.join(stateDir,'uploads')},path.join(root,'web'));
  await ready(ports.web);
  await startGateway();
  const origin=await tunnelOrigin();
  await updateAgent(origin);
  console.log('[personal-test] Ready. Telegram is owner-only; phone calls are simulated. Kokoro WebRTC tests use the real agent.');
})().catch(error=>{console.error('[personal-test]',error.message);stop(1);});
