import {doctorCall} from '../doctor-call.js'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createServer } from 'node:net'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createMemoryServer, demoCredentials } from './server.js'

const dir=mkdtempSync(join(tmpdir(),'medimitra-integration-'))
const memory=createMemoryServer({path:join(dir,'memory.sqlite'),credentials:demoCredentials})
const children=[]
const root=fileURLToPath(new URL('../',import.meta.url))
async function freePort(){
  const server=createServer()
  await new Promise(r=>server.listen(0,'127.0.0.1',r))
  const port=server.address().port
  await new Promise(r=>server.close(r))
  return port
}
async function request(url,path,body,token){
  const r=await fetch(url+path,{method:body===undefined?'GET':'POST',
    headers:{'Content-Type':'application/json',...(token?{Authorization:'Bearer '+token}:{})},
    ...(body===undefined?{}:{body:JSON.stringify(body)})})
  const data=await r.json()
  assert.ok(r.ok,JSON.stringify({status:r.status,data}))
  return data
}
async function wait(url){
  for(let i=0;i<100;i++){
    try { if((await fetch(url+'/health')).ok) return } catch {}
    await new Promise(r=>setTimeout(r,100))
  }
  throw Error('Service did not start: '+url)
}
try {
  await new Promise(r=>memory.server.listen(0,'127.0.0.1',r))
  const mem='http://127.0.0.1:'+memory.server.address().port
  const voicePort=await freePort(),clinicPort=await freePort(),webPort=await freePort()
  const voice='http://127.0.0.1:'+voicePort,clinic='http://127.0.0.1:'+clinicPort,web='http://127.0.0.1:'+webPort
  const env={...process.env,MEMORY_URL:mem,MEMORY_PATIENT_ID:'demo-patient',VOICE_URL:voice,CLINIC_URL:clinic,
    MEDIMITRA_NO_DOTENV:'1',TELEGRAM_BOT_TOKEN:'',SARVAM_API_KEY:'',FIXTURES:'none',VOICE_MODE:'mock',CAL_API_KEY:'',CAL_CALLBACK_EVENT_ID:'',
    DOCTOR_MEMORY_TOKEN:'demo-doctor-token',DOCTOR_CALL_SECRET:'test-internal',DEBRIEF_STATE_FILE:join(dir,'debriefs.json'),
    CLINIC_VISITS_FILE:join(dir,'visits.json'),BRIEFING_STATE_FILE:join(dir,'briefings.json'),
    VOICE_CALLBACK_SECRET:'test-callback',VOICE_TOOLS_SECRET:'test-tools',ALLOW_DEMO_PATIENT_FALLBACK:'1',CALENDAR_MODE:'seed'}
  for(const [folder,extra] of [['voice',{PORT:String(voicePort),MEMORY_TOKEN:'demo-voice-token'}],
    ['clinic',{CLINIC_PORT:String(clinicPort),MEMORY_TOKEN:'demo-intake-token'}],
    ['web',{PORT:String(webPort)}]]) {
    children.push(spawn(process.execPath,['server.js'],{cwd:join(root,folder),env:{...env,...extra},stdio:'ignore'}))
  }
  await Promise.all([wait(voice),wait(clinic),wait(web)])
  const matched=await request(voice,'/tools/match-doctors',{
    concern:'Knee pain',language:'en',maxFeeInr:'950',mode:'video',city:''},'test-tools')
  assert.equal(matched.doctors.length,3)
  const availability=await request(voice,'/tools/check-availability',{shortlistToken:matched.shortlistToken},'test-tools')
  assert.deepEqual(availability.doctors.map(d=>d.doctorId),matched.doctors.map(d=>d.id))
  const chosen=availability.doctors[0]
  const selection={intakeId:'call-123',doctorId:chosen.doctorId,slotId:chosen.slots[0].slotId,
    shortlistToken:matched.shortlistToken,confirmed:true}
  const reservation=await request(voice,'/tools/book-doctor',selection,'test-tools')
  const replay=await request(voice,'/tools/book-doctor',selection,'test-tools')
  assert.equal(reservation.bookingId,replay.bookingId)
  const dashboard=await request(clinic,'/matched-bookings/list',{},'demo-doctor-token')
  assert.equal(dashboard.bookings[0].bookingId,reservation.bookingId)
  await request(clinic,'/matched-bookings/'+reservation.bookingId+'/notes',{text:'Synthetic doctor note',requestKey:'note-ui-1'},'demo-doctor-token')
  const handoff=await request(clinic,'/matched-bookings/'+reservation.bookingId+'/context',{},'demo-doctor-token')
  assert.ok(handoff.entries.some(e=>e.kind==='doctor_note' && e.text==='Synthetic doctor note'))
  const denied=await fetch(clinic+'/matched-bookings/'+reservation.bookingId+'/context',{
    method:'POST',headers:{Authorization:'Bearer demo-voice-token','Content-Type':'application/json'},body:'{}'})
  assert.equal(denied.status,403)

  await request(mem,'/v1/updates',{patientId:'demo-patient',text:'Telegram report',requestKey:'tg-1'},'demo-telegram-token')
  await request(voice,'/intakes',{intakeId:'visit-1',concern:'Voice concern',language:'en',consent:true})
  await request(voice,'/callbacks/completed',{intakeId:'visit-1',callId:'call-1',summary:'Call report'},'test-callback')
  const {slots}=await request(clinic,'/slots?language=en')
  const booking=await request(clinic,'/bookings',{intakeId:'visit-1',slotId:slots[0].slotId,language:'en',summary:'Voice concern',unknowns:[]})
  await request(clinic,'/bookings/'+booking.bookingId+'/notes',{text:'Doctor follow-up',requestKey:'note-1'},'demo-doctor-token')
  const history=await request(clinic,'/doctor-context',{},'demo-doctor-token')
  assert.deepEqual(history.entries.map(e=>e.text),['Synthetic doctor note','Telegram report','Voice concern','Call report','Doctor follow-up'])
  const voiceHistory=await request(mem,'/v1/context',{patientId:'demo-patient'},'demo-voice-token')
  assert.equal(voiceHistory.entries.at(-1).kind,'doctor_note')
  await request(web,'/voice/intakes',{intakeId:'call-web',patientId:'web-0123456789',concern:'Separate report',language:'en',consent:true})
  const separate=await request(mem,'/v1/context',{patientId:'web-0123456789'},'demo-voice-token')
  assert.equal(separate.entries[0].text,'Separate report')
  const original=await request(mem,'/v1/context',{patientId:'demo-patient'},'demo-voice-token')
  assert.ok(!original.entries.some(e=>e.text==='Separate report'))
  const webSelection={...selection,intakeId:'call-web',slotId:chosen.slots[1].slotId}
  const webBooking=await request(web,'/voice/tools/book-doctor',webSelection,'test-tools')
  assert.equal(webBooking.patientId,'web-0123456789')
  const webDashboard=await request(web,'/clinic/matched-bookings/list',{patientId:'web-0123456789'},'demo-doctor-token')
  assert.equal(webDashboard.bookings[0].bookingId,webBooking.bookingId)
  const cmd=(...args)=>doctorCall(args,{CLINIC_PORT:clinicPort},()=>{})
  const doctor='demo-doctor-token'
  const path='/matched-bookings/'+webBooking.bookingId
  assert.equal(webDashboard.bookings[0].summary,'Separate report')
  await assert.rejects(cmd(),/Multiple visits/)
  await assert.rejects(cmd(reservation.bookingId),/summary_missing/)
  const forbidden=await fetch(clinic+path+'/debrief',{method:'POST',headers:{Authorization:'Bearer demo-voice-token'}})
  assert.equal(forbidden.status,403)
  assert.equal((await fetch(web+'/voice/debriefs',{method:'POST'})).status,401)
  assert.equal((await fetch(web+'/voice/debriefs/'+booking.bookingId)).status,401)
  await request(mem,'/v1/updates',{patientId:webBooking.patientId,encounterId:'other',text:'Unrelated',requestKey:'other'},'demo-voice-token')
  const corrected='Corrected at intake'
  await request(mem,'/v1/updates',{patientId:webBooking.patientId,encounterId:webBooking.intakeId,
    text:'Patient-confirmed summary: '+corrected,requestKey:'tg-confirm'},'demo-telegram-token')
  const updated=await request(clinic,'/matched-bookings/list',{},doctor)
  assert.equal(updated.bookings.find(b=>b.bookingId===webBooking.bookingId).summary,corrected)
  assert.equal((await cmd('--brief',webBooking.bookingId)).status,'simulated')
  assert.equal((await cmd('--status',booking.bookingId)).status,'scheduled')
  const [standard,matchedCall,replayCall]=await Promise.all([cmd(booking.bookingId),cmd(webBooking.bookingId),
    request(web,'/clinic'+path+'/debrief',{},doctor)])
  assert.equal(replayCall.status,'simulated')
  for(const result of [standard,matchedCall]){
    assert.equal(result.status,'complete')
    assert.equal(result.followup.status,'scheduled')
    assert.match(result.instructions,/^Simulated visit notes/)
  }
  assert.equal((await cmd('--status',booking.bookingId)).followup.id,standard.followup.id)
  assert.equal((await cmd(webBooking.bookingId)).followup.id,matchedCall.followup.id)
  const notes=await request(clinic,path+'/context',{},doctor)
  assert.equal(notes.entries.filter(e=>e.kind==='doctor_note' && e.encounterId===webBooking.intakeId && e.text===matchedCall.instructions).length,1)
  const legacy=await request(clinic,'/bookings/'+booking.bookingId+'/context',{},doctor)
  assert.equal(legacy.entries.filter(e=>e.kind==='doctor_note' && e.encounterId===booking.intakeId && e.text===standard.instructions).length,1)
  console.log('Cross-channel integration and doctor callbacks passed')
} finally {
  await Promise.all(children.map(c=>new Promise(r=>{if(c.exitCode!==null) return r();c.once('exit',r);c.kill()})))
  await new Promise(r=>memory.server.close(r));memory.close()
  rmSync(dir,{recursive:true,force:true})
}
