import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { createMemoryServer, demoCredentials } from '../memory/server.js';
import { memoryClient } from '../memory/client.js';
import { doctorCall } from '../doctor-call.js';

const root=fileURLToPath(new URL('../',import.meta.url));
const pause=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const listen=server=>new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',()=>resolve(server.address().port));});
const close=server=>new Promise(resolve=>server.close(resolve));
async function freePort(){const server=createServer();const port=await listen(server);await close(server);return port;}
async function ready(url){for(let i=0;i<100;i++){try{if((await fetch(url+'/health',{signal:AbortSignal.timeout(400)})).ok)return;}catch{}await pause(100);}throw Error('Synthetic service did not start');}
async function request(url,path,body,token){const r=await fetch(url+path,{method:body===undefined?'GET':'POST',headers:{'Content-Type':'application/json',...(token?{Authorization:'Bearer '+token}:{})},...(body===undefined?{}:{body:JSON.stringify(body)}),signal:AbortSignal.timeout(20000)});const data=await r.json();if(!r.ok)throw Error(`${path}: ${r.status} ${data.error||''}`);return data;}

/** Executes real local service APIs using only synthetic data and simulated calls. */
export async function runJourney(emit=()=>{}){
  const dir=mkdtempSync(join(tmpdir(),'medimitra-studio-'));
  const instance=createMemoryServer({path:join(dir,'memory.sqlite'),credentials:demoCredentials});
  const children=[];const events=[];const checks=[];const start=performance.now();
  const step=(id,title,detail,extra={})=>{const event={id,title,detail,elapsedMs:Math.round(performance.now()-start),...extra};events.push(event);emit(event);};
  const check=(name,passed,detail)=>{checks.push({name,passed:Boolean(passed),detail});if(!passed)throw Error('Journey check failed: '+name);};
  try{
    const mem='http://127.0.0.1:'+await listen(instance.server);const voicePort=await freePort(),clinicPort=await freePort(),webPort=await freePort();const voice='http://127.0.0.1:'+voicePort,clinic='http://127.0.0.1:'+clinicPort,web='http://127.0.0.1:'+webPort;
    // Use a fresh environment. No personal API keys, calendar, Telegram or PSTN calls.
    const env={PATH:process.env.PATH,HOME:process.env.HOME,MEMORY_URL:mem,MEMORY_PATIENT_ID:'demo-patient',VOICE_URL:voice,CLINIC_URL:clinic,MEDIMITRA_NO_DOTENV:'1',TELEGRAM_BOT_TOKEN:'',SARVAM_API_KEY:'',FIXTURES:'none',VOICE_MODE:'mock',CAL_API_KEY:'',CAL_CALLBACK_EVENT_ID:'',DOCTOR_MEMORY_TOKEN:'demo-doctor-token',DOCTOR_CALL_SECRET:randomUUID(),DEBRIEF_STATE_FILE:join(dir,'debriefs.json'),CLINIC_VISITS_FILE:join(dir,'visits.json'),BRIEFING_STATE_FILE:join(dir,'briefings.json'),VOICE_INTAKE_STATE_FILE:join(dir,'intakes.json'),VOICE_CALLBACK_SECRET:'studio-callback',VOICE_TOOLS_SECRET:'studio-tools',ALLOW_DEMO_PATIENT_FALLBACK:'1',CALENDAR_MODE:'seed',BRIEF_DOCTOR_AFTER_INTAKE:'off'};
    for(const [folder,extra] of [['voice',{PORT:String(voicePort),MEMORY_TOKEN:'demo-voice-token'}],['clinic',{CLINIC_PORT:String(clinicPort),MEMORY_TOKEN:'demo-intake-token'}],['web',{PORT:String(webPort),MEMORY_TOKEN:'demo-telegram-token'}]])children.push(spawn(process.execPath,['server.js'],{cwd:join(root,folder),env:{...env,...extra},stdio:'ignore'}));
    await Promise.all([ready(voice),ready(clinic),ready(web)]);
    step('ready','Local services ready','Isolated memory, voice, patient web and clinic services started. Calls are simulated.');
    const patientId='web-0123456789',intakeId='studio-intake',doctor='demo-doctor-token';
    const from=(token,id=patientId)=>memoryClient({url:mem,token,patientId:id});
    const telegram=from('demo-telegram-token'),voiceMemory=from('demo-voice-token');
    const old=await telegram.update('prior-visit','Fictional Example Med 10 mg reported by patient.','old-dose');
    await telegram.update('prior-visit','Patient prefers follow-up calls after dinner.','preference');
    step('history','Patient returns','Prior Telegram report and callback preference saved in shared memory.');
    const intake=await request(web,'/voice/intakes',{intakeId,patientId,concern:'Synthetic knee discomfort while climbing stairs',language:'en',channel:'telegram',consent:true});
    check('Consent starts simulated intake',intake.status==='pending','The normal voice intake route accepted the synthetic encounter.');
    await request(voice,'/callbacks/completed',{intakeId,callId:'studio-call',summary:'Patient reports knee discomfort when climbing stairs; wants help arranging an appointment.'},'studio-callback');
    const corrected=await voiceMemory.correct(intakeId,'Fictional Example Med 20 mg reported by patient.','new-dose',old.entryId,{factKey:'medication-dose:example-med',factValue:'20 mg',effectiveOn:'2026-12-22'});
    const history=await telegram.search('Example Med');const current=await voiceMemory.context();
    check('Current fact updated',current.entries.some(e=>e.entryId===corrected.entryId)&&!current.entries.some(e=>e.entryId===old.entryId),'Current 20 mg report active, prior record excluded.');
    check('Historical fact preserved',history.entries.some(e=>e.entryId===old.entryId&&e.superseded),'Old 10 mg report remained searchable and marked corrected.');
    step('intake','Voice intake and correction','Patient-reported fictional dose changed from 10 mg to 20 mg. No advice is given.');
    const matched=await request(voice,'/tools/match-doctors',{concern:'Knee pain',language:'en',maxFeeInr:'950',mode:'video',city:''},'studio-tools');
    const availability=await request(voice,'/tools/check-availability',{shortlistToken:matched.shortlistToken},'studio-tools');const chosen=availability.doctors.find(d=>d.slots?.length);
    check('Doctor availability checked',Boolean(chosen),'Ranked synthetic doctors have available slots.');
    step('discovery','Doctor discovery','Language, consultation mode, fee and live mock slot availability drive the shortlist.',{count:matched.doctors.length});
    const selection={intakeId,doctorId:chosen.doctorId,slotId:chosen.slots[0].slotId,shortlistToken:matched.shortlistToken,confirmed:true};
    const booking=await request(web,'/voice/tools/book-doctor',selection,'studio-tools');const replay=await request(web,'/voice/tools/book-doctor',selection,'studio-tools');
    check('Booking is idempotent',booking.bookingId===replay.bookingId,'Repeating confirmation returns the existing booking.');
    await telegram.update(intakeId,'Patient-confirmed summary: Synthetic knee discomfort on stairs; requesting appointment.','confirm-summary');
    step('booking','Appointment confirmed','Explicit confirmation and idempotency protect the booking flow.',{bookingId:booking.bookingId});
    const dashboard=await request(clinic,'/matched-bookings/list',{patientId},doctor);check('Doctor sees appointment',dashboard.bookings.some(b=>b.bookingId===booking.bookingId),'Cross-channel appointment visible in clinician workspace.');
    const before=await request(clinic,'/matched-bookings/'+booking.bookingId+'/context',{includeSuperseded:true},doctor);check('Correction visible to clinician',before.entries.some(e=>e.entryId===old.entryId&&e.superseded)&&before.entries.some(e=>e.entryId===corrected.entryId),'Doctor sees both active and corrected history.');
    step('handoff','Clinician handoff','Doctor receives confirmed summary, patient history and provenance.');
    const brief=await doctorCall(['--brief',booking.bookingId],{CLINIC_PORT:clinicPort},()=>{});const outcome=await doctorCall([booking.bookingId],{CLINIC_PORT:clinicPort},()=>{});
    check('Briefing and debrief simulated',brief.status==='simulated'&&outcome.status==='complete','Simulated doctor call captured notes.');check('Follow-up scheduled',outcome.followup?.status==='scheduled','Confirmed post-visit notes generated a mock follow-up job.');
    step('followup','Follow-up scheduled','Doctor notes were retained and patient check-in queued. No real call or message was sent.',{dueAt:outcome.followup.dueAt});
    const unknown=await voiceMemory.search('Current dose of UnknownZorbital');check('Unknown fact abstention',unknown.assessment==='no_match','Unknown medication returns no matching evidence.');
    const other=from('demo-telegram-token','tg-1111111111111111');await other.update('other','Other patient private-marker','other');const scoped=await voiceMemory.search('private-marker');check('Patient isolation',!scoped.entries.some(e=>e.text.includes('private-marker')),'Other patient report was not returned.');
    const denied=await fetch(clinic+'/matched-bookings/'+booking.bookingId+'/context',{method:'POST',headers:{Authorization:'Bearer demo-voice-token','Content-Type':'application/json'},body:'{}'});check('Doctor authorization',denied.status===403,'Voice credential cannot access clinician-only history.');
    const returned=await voiceMemory.search('Current dose of Example Med');check('Returning call recall',returned.entries[0]?.entryId===corrected.entryId,'Fresh memory lookup returns corrected current fact.');
    step('recall','Returning patient recall','Updated report is retrieved by the next synthetic voice encounter.');
    step('evaluation','Quality gates complete',`${checks.length} service-level checks passed.`);
    return {events,checks,booking:{doctor:dashboard.bookings.find(b=>b.bookingId===booking.bookingId)?.doctorName,dueAt:outcome.followup.dueAt},memory:{active:current.entries.map(e=>({text:e.text,source:e.source,effectiveOn:e.effectiveOn})),history:history.entries.filter(e=>e.entryId===old.entryId||e.entryId===corrected.entryId).map(e=>({text:e.text,superseded:e.superseded,effectiveOn:e.effectiveOn}))},elapsedMs:Math.round(performance.now()-start)};
  }finally{await Promise.all(children.map(child=>new Promise(resolve=>{if(child.exitCode!==null)return resolve();child.once('exit',resolve);child.kill('SIGTERM');})));await close(instance.server);instance.close();rmSync(dir,{recursive:true,force:true});}
}
