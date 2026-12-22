import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createMemoryServer, demoCredentials } from './server.js'

async function fixture(options={}) {
  const dir=mkdtempSync(join(tmpdir(),'medimitra-memory-'))
  const config={path:join(dir,'test.sqlite'),credentials:demoCredentials,...options}
  const instance=createMemoryServer(config)
  await new Promise(resolve=>instance.server.listen(0,'127.0.0.1',resolve))
  const url='http://127.0.0.1:'+instance.server.address().port
  async function post(path,token,data,headers={}) {
    const r=await fetch(url+path,{method:'POST',headers:{'Content-Type':'application/json',
      ...(token?{Authorization:'Bearer '+token}:{}),...headers},body:JSON.stringify(data)})
    return {status:r.status,body:await r.json()}
  }
  let closed=false
  async function close(){
    if(closed)return
    closed=true
    await new Promise(resolve=>instance.server.close(resolve))
    instance.close()
  }
  return {url,post,close,config,cleanup:()=>rmSync(dir,{recursive:true,force:true})}
}
test('shared reads, role restrictions, idempotency, corrections and persistence',async()=>{
  const f=await fixture()
  try {
    const p={patientId:'demo-patient',encounterId:'visit-1',text:'Patient reports knee pain',requestKey:'msg-1'}
    let r=await f.post('/v1/updates','demo-telegram-token',p)
    assert.equal(r.status,200)
    const entry=r.body
    assert.equal((await f.post('/v1/updates','demo-telegram-token',p)).body.entryId,entry.entryId)
    assert.equal((await f.post('/v1/updates','demo-telegram-token',{...p,text:'Different'})).status,409)
    assert.equal((await f.post('/v1/doctor-notes','demo-voice-token',p)).status,403)
    assert.equal((await f.post('/v1/context','demo-voice-token',{patientId:'other'})).status,403)
    assert.equal((await f.post('/v1/context',null,{patientId:'demo-patient'})).status,401)
    r=await f.post('/v1/doctor-notes','demo-doctor-token',{...p,text:'Clinician note',requestKey:'note-1'})
    assert.equal(r.body.kind,'doctor_note')
    r=await f.post('/mcp','demo-doctor-token',{jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'correct_memory',
      arguments:{...p,text:'Corrected report',requestKey:'correction-1',supersedes:entry.entryId,kind:'patient_report'}}})
    assert.equal(r.body.result.isError,true)
    r=await f.post('/mcp','demo-intake-token',{jsonrpc:'2.0',id:2,method:'tools/call',params:{name:'correct_memory',
      arguments:{...p,text:'Corrected report',requestKey:'correction-1',supersedes:entry.entryId,kind:'patient_report'}}})
    assert.equal(r.body.result.isError,undefined)
    r=await f.post('/v1/context','demo-voice-token',{patientId:'demo-patient'})
    assert.deepEqual(r.body.entries.map(e=>e.text),['Clinician note','Corrected report'])
    const historical=await f.post('/v1/doctor-context','demo-doctor-token',{patientId:'demo-patient',includeSuperseded:true})
    assert.equal(historical.status,200)
    assert.equal(historical.body.entries.find(e=>e.entryId===entry.entryId).superseded,true)
    assert.equal(historical.body.entries.find(e=>e.text==='Corrected report').superseded,false)
    assert.equal((await f.post('/v1/context','demo-voice-token',{patientId:'demo-patient',includeSuperseded:true})).status,403)
    await f.close()
    const reopened=createMemoryServer(f.config)
    await new Promise(resolve=>reopened.server.listen(0,'127.0.0.1',resolve))
    const response=await fetch('http://127.0.0.1:'+reopened.server.address().port+'/v1/context',{
      method:'POST',headers:{Authorization:'Bearer demo-voice-token','Content-Type':'application/json'},
      body:JSON.stringify({patientId:'demo-patient'})})
    assert.equal((await response.json()).entries.length,2)
    await new Promise(resolve=>reopened.server.close(resolve)); reopened.close()
  } finally { await f.close(); f.cleanup() }
})
test('Telegram webhook only accepts linked private chats and deduplicates writes',async()=>{
  const sent=[]
  const f=await fixture({telegramSecret:'secret',telegramBotToken:'fake',telegramBindings:{'42':{actorId:'telegram-demo',patientId:'demo-patient'}},
    telegramFetch:async(_,options)=>{sent.push(JSON.parse(options.body));return {ok:true}}})
  try {
    const msg={update_id:123,message:{chat:{id:42,type:'private'},text:'Since Monday'}}
    assert.equal((await f.post('/telegram/webhook',null,msg)).status,401)
    const headers={'X-Telegram-Bot-Api-Secret-Token':'secret'}
    assert.equal((await f.post('/telegram/webhook',null,msg,headers)).status,200)
    assert.equal((await f.post('/telegram/webhook',null,msg,headers)).status,200)
    assert.equal((await f.post('/telegram/webhook',null,{...msg,message:{...msg.message,chat:{id:43,type:'private'}}},headers)).status,403)
    const r=await f.post('/v1/context','demo-voice-token',{patientId:'demo-patient'})
    assert.equal(r.body.entries.length,1)
    assert.equal(sent.length,2)
  } finally { await f.close(); f.cleanup() }
})


test('doctor handoffs are limited to authorized patient reports',async()=>{
  const {openStore}=await import('./store.js')
  const store=openStore(':memory:')
  const telegram={id:'tg',role:'telegram',patients:['demo-patient','other-patient']}
  const doctor={id:'doc',role:'doctor',patients:['demo-patient']}
  try{
    store.append(telegram,{patientId:'demo-patient',encounterId:'i1',text:'Synthetic summary',requestKey:'r1'})
    store.append(telegram,{patientId:'other-patient',encounterId:'i2',text:'Other summary',requestKey:'r2'})
    assert.deepEqual(store.doctorHandoffs(doctor).map(e=>e.patientId),['demo-patient'])
    assert.throws(()=>store.doctorHandoffs(telegram))
  }finally{store.close()}
})
