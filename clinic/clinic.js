import {readFileSync} from 'node:fs'
import {createHash,randomUUID} from 'node:crypto'
import {memoryClient} from '../memory/client.js'
import {doctorCalls} from './doctor-calls.js'
import {matchedProxy} from './matched-proxy.js'
const page = readFileSync(new URL('./doctor.html',import.meta.url))
const assets = {
  '/doctor.css':['text/css; charset=utf-8',readFileSync(new URL('./doctor.css',import.meta.url))],
  '/doctor.js':['text/javascript; charset=utf-8',readFileSync(new URL('./doctor.js',import.meta.url))]
}
const minute = 60000
export function calendar(now) {
  return ['Dr A','Dr B'].map((doctor,i)=>({
    doctor, slotId:'s'+(i+1), language:'en', languages:['en','kn'],
    startsAt:new Date(Math.ceil(now/minute)*minute+(330+30+60*i)*minute)
      .toISOString().slice(0,19)+'+05:30'
  }))
}
const valid = x=>typeof x==='string' && x.trim().length>0 && x.length<=1000
const id = x=>valid(x) && /^[\w-]{1,100}$/.test(x)
const supportsLanguage = (slot,language)=>(slot.languages??[slot.language]).includes(language)
export function clinic({now=Date.now, slots=calendar(now()), schedule=setTimeout,
  env=process.env, voice=process.env.VOICE_URL || 'http://127.0.0.1:3001', calendarBackend, memory=process.env.MEMORY_URL?memoryClient():null}={}) {
  const bookings=new Map()
  const calls=doctorCalls({voice,now,schedule,bookings,memory,env})
  const reserved=new Set(slots.filter(slot=>[...bookings.values()].some(b=>
    b.slotId===slot.slotId && b.startsAt===slot.startsAt)).map(slot=>slot.slotId))
  if(env.DOCTOR_MEMORY_TOKEN && env.MEMORY_URL) {
    void calls.sync()
    setInterval(calls.sync,30000).unref()
  }
  let bookingQueue=Promise.resolve()
  return async (req,res)=>{
    function reply(code,data) {
      res.writeHead(code,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'})
      res.end(JSON.stringify(data))
    }
    const error=(code,error)=>reply(code,{error})
    try {
      const {pathname,searchParams}=new URL(req.url,'http://localhost')
      const route=req.method+' '+pathname
      if(route==='GET /workspace/config') return reply(200,{demo:process.env.MEMORY_TOKEN==='demo-intake-token'})
      if(route==='GET /health') return reply(200,{ok:true})
      if(req.method==='GET' && assets[pathname]) {
        res.writeHead(200,{'Content-Type':assets[pathname][0],'Cache-Control':'no-cache'})
        return res.end(assets[pathname][1])
      }
      if(route==='GET /doctor'){
        res.writeHead(200,{'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store'})
        return res.end(page)
      }
      if(route==='GET /slots'){
        const lang=searchParams.get('language')??'en'
        const candidates=slots.filter(s=>supportsLanguage(s,lang) &&
          !reserved.has(s.slotId) && Date.parse(s.startsAt)>now())
        const available=calendarBackend?await calendarBackend.available(candidates):candidates
        return reply(200,{slots:available.filter(s=>!reserved.has(s.slotId) && Date.parse(s.startsAt)>now())
          .map(({slotId,doctor,startsAt})=>({slotId,doctor,language:lang,startsAt}))})
      }
      if(route==='POST /matched-bookings' || route==='POST /matched-bookings/list' || /^POST \/matched-bookings\/[\w-]+\/(context|notes|followup)$/.test(route))
        return await matchedProxy(req,res,{url:process.env.MEMORY_URL,patientId:process.env.MEMORY_PATIENT_ID})
      if(route==='POST /workspace/demo-visit') {
        if(process.env.MEMORY_TOKEN!=='demo-intake-token' || !process.env.MEMORY_URL)
          return error(403,'demo_only')
        const call=async(path,body)=>{
          const response=await fetch(process.env.MEMORY_URL+path,{method:'POST',redirect:'error',
            headers:{'Content-Type':'application/json',Authorization:'Bearer demo-intake-token'},
            signal:AbortSignal.timeout(5000),body:JSON.stringify(body)})
          const data=await response.json()
          if(!response.ok) throw Error('demo unavailable')
          return data
        }
        const match=await call('/v1/doctor-match',{concern:'Knee pain on stairs',language:'en',maxFeeInr:950,mode:'video'})
        const availability=await call('/v1/doctor-availability',{shortlistToken:match.shortlistToken})
        const selected=availability.doctors.find(d=>d.slots.length)
        if(!selected) return error(409,'no_demo_slots')
        const intakeId='sample-'+randomUUID()
        const booking=await call('/v1/matched-bookings',{patientId:'demo-patient',intakeId,doctorId:selected.doctorId,
          slotId:selected.slots[0].slotId,shortlistToken:match.shortlistToken,requestKey:intakeId,confirmed:true})
        await memory.update(intakeId,'Synthetic example: knee discomfort on stairs since Saturday.',intakeId)
        return reply(201,booking)
      }
      if(route==='POST /workspace/legacy') {
        if(!memory) return error(503,'memory_unavailable')
        const bearer=req.headers.authorization?.match(/^Bearer (.+)$/)?.[1]
        if(!bearer) return error(401,'doctor_credential_required')
        let raw=''
        for await(const chunk of req){raw+=chunk;if(raw.length>1000)return error(400,'invalid_body')}
        let patientId
        try { patientId=JSON.parse(raw).patientId } catch { return error(400,'invalid_json') }
        if(patientId!=null && !id(patientId)) return error(400,'invalid_patient')
        try {
          if(patientId!=null){
            await memory.forPatient(patientId).doctorContext(bearer)
            return reply(200,{bookings:[...bookings.values()].filter(b=>(b.patientId??'demo-patient')===patientId)})
          }
          const visible=[]
          await memory.doctorContext(bearer)
          for(const b of bookings.values()){
            try { await memory.forPatient(b.patientId??'demo-patient').doctorContext(bearer); visible.push(b) } catch {}
          }
          return reply(200,{bookings:visible})
        } catch { return error(403,'doctor_access_denied') }
      }
      if(route==='GET /bookings') {
        if(memory) return error(401,'use_authorized_workspace')
        return reply(200,{bookings:[...bookings.values()]})
      }
      if(route==='POST /doctor-context') {
        if(!memory) return error(503,'memory_unavailable')
        const bearer=req.headers.authorization?.match(/^Bearer (.+)$/)?.[1]
        if(!bearer) return error(401,'doctor_credential_required')
        try { return reply(200,await memory.doctorContext(bearer)) }
        catch { return error(403,'doctor_access_denied') }
      }
      const historyRoute=route.match(/^POST \/bookings\/([\w-]+)\/context$/)
      if(historyRoute) {
        if(!memory) return error(503,'memory_unavailable')
        const b=bookings.get(historyRoute[1])
        if(!b) return error(404,'booking_missing')
        const bearer=req.headers.authorization?.match(/^Bearer (.+)$/)?.[1]
        if(!bearer) return error(401,'doctor_credential_required')
        let raw=''
        for await(const chunk of req){raw+=chunk;if(raw.length>1000)return error(400,'invalid_body')}
        let input={}
        try {if(raw)input=JSON.parse(raw)}catch{return error(400,'invalid_json')}
        if(!input||Object.keys(input).some(key=>key!=='includeSuperseded')||(input.includeSuperseded!==undefined&&typeof input.includeSuperseded!=='boolean'))return error(400,'invalid_input')
        try { return reply(200,await (b.patientId?memory.forPatient(b.patientId):memory).doctorContext(bearer,input)) }
        catch { return error(403,'doctor_access_denied') }
      }
      // Confirmed intake summaries, booked or not, for the doctor page.
      if(route==='POST /recent-intakes' || /^POST \/intakes\/[\w-]+\/(briefing-result|visit-notes|visit-notes-result)$/.test(route)) {
        const bearer=req.headers.authorization?.match(/^Bearer (.+)$/)?.[1]
        if(!bearer) return error(401,'doctor_credential_required')
        if(!process.env.MEMORY_URL) return error(503,'memory_unavailable')
        const memoryCall=async(path,data)=>{
          const r=await fetch(process.env.MEMORY_URL+path,{method:'POST',redirect:'error',signal:AbortSignal.timeout(5000),
            headers:{'Content-Type':'application/json',Authorization:'Bearer '+bearer},body:JSON.stringify(data)})
          const out=await r.json().catch(()=>({}))
          if(!r.ok) throw Object.assign(Error(out.error||'memory_unavailable'),{status:r.status===403?403:503})
          return out
        }
        try {
          const recent=await memoryCall('/v1/recent-intakes',{hours:72,limit:30})
          if(route==='POST /recent-intakes') return reply(200,recent)
          const [,intakeId,action]=route.match(/^POST \/intakes\/([\w-]+)\/([\w-]+)$/)
          const intake=recent.intakes.find(i=>i.intakeId===intakeId)
          if(!intake) return error(404,'intake_missing')
          const secret=env.DOCTOR_CALL_SECRET
          const voiceCall=async(method,path,data)=>{
            const r=await fetch(voice+path,{method,redirect:'error',signal:AbortSignal.timeout(12000),
              headers:{'Content-Type':'application/json',...(secret?{Authorization:'Bearer '+secret}:{})},body:data&&JSON.stringify(data)})
            const out=await r.json().catch(()=>({}))
            return {status:r.status,body:out}
          }
          if(action==='briefing-result') {
            const r=await voiceCall('GET','/briefings/intake-'+intakeId)
            return reply(200,r.status===404?{status:'not_started'}:r.body)
          }
          if(action==='visit-notes-result') {
            const r=await voiceCall('GET','/debriefs/visit-'+intakeId)
            return reply(200,r.status===404?{status:'not_started'}:r.body)
          }
          const brief=('Visit notes for the patient who confirmed this summary: '+intake.summary).slice(0,1000)
          const r=await voiceCall('POST','/debriefs',{bookingId:'visit-'+intakeId,intakeId,patientId:intake.patientId,
            language:['en','hi','kn','ta','te'].includes(intake.language)?intake.language:'en',brief,concern:intake.summary.slice(0,1000)})
          return r.status<300?reply(200,r.body):error(r.status,r.body.error||'voice_unavailable')
        } catch(err) { return error(err.status||503,err.message||'unavailable') }
      }
      const doctorCall=route.match(/^POST \/(bookings|matched-bookings)\/([\w-]+)\/(brief|debrief|briefing-result|debrief-result)$/)
      if(doctorCall) {
        try {return reply(200,await calls.handle(req,doctorCall))}
        catch(err) {return error(err.status||503,err.code||'voice_unavailable')}
      }
      const noteRoute=route.match(/^POST \/bookings\/([\w-]+)\/notes$/)
      if(noteRoute) {
        if(!memory) return error(503,'memory_unavailable')
        const b=bookings.get(noteRoute[1])
        if(!b) return error(404,'booking_missing')
        const bearer=req.headers.authorization?.match(/^Bearer (.+)$/)?.[1]
        if(!bearer) return error(401,'doctor_credential_required')
        let raw=''
        for await(const chunk of req) { raw+=chunk; if(raw.length>16000) return error(400,'invalid_body') }
        let data
        try { data=JSON.parse(raw) } catch { return error(400,'invalid_json') }
        if(!valid(data?.text) || !id(data?.requestKey)) return error(400,'invalid_note')
        try { return reply(200,await (b.patientId?memory.forPatient(b.patientId):memory).doctorNote(b.intakeId,data.text,data.requestKey,bearer)) }
        catch { return error(503,'note_not_saved_check_credential') }
      }
      if(route!=='POST /bookings') return error(404,'not_found')
      let body=''
      req.setEncoding('utf8')
      for await(const chunk of req){
        body+=chunk
        if(body.length>16000) return error(400,'invalid_body')
      }
      let input
      try { input=JSON.parse(body)??{} } catch { return error(400,'invalid_json') }
      const {intakeId,slotId,language,summary,unknowns,patientId,patientName}=input
      if((patientId!==undefined && !id(patientId)) || !id(intakeId)||!id(slotId)||!valid(language)||!valid(summary)||
        !Array.isArray(unknowns)||!unknowns.every(valid)||(patientName!==undefined && !(valid(patientName) && patientName.length<=60))) return error(400,'invalid_booking')
      const slot=slots.find(s=>s.slotId===slotId)
      if(!slot) return error(404,'slot_missing')
      if(!supportsLanguage(slot,language)) return error(400,'language_mismatch')
      const confirmation=bookingId=>({bookingId,intakeId,slotId,status:'confirmed'})
      // Serialize the recheck and Calendar write so competing requests cannot both confirm.
      const previous=bookingQueue
      let finish
      bookingQueue=new Promise(resolve=>{finish=resolve})
      await previous
      try {
        for(const b of bookings.values()) if(b.intakeId===intakeId){
          if(b.slotId===slotId && b.patientId===patientId && b.language===language && b.summary===summary &&
            JSON.stringify(b.unknowns)===JSON.stringify(unknowns)) return reply(200,confirmation(b.bookingId))
          return error(409,'intake_already_booked')
        }
        const start=Date.parse(slot.startsAt)
        if(reserved.has(slotId)||start<=now()) return error(409,'slot_taken')
        const bookingId=calendarBackend
          ?createHash('sha256').update(JSON.stringify([intakeId,slotId,language,summary,unknowns])).digest('hex').slice(0,32)
          :randomUUID()
        const calendarEvent=calendarBackend?await calendarBackend.reserve(slot,bookingId):{}
        if(!calendarEvent) return error(409,'slot_taken')
        const b={doctor:slot.doctor,startsAt:slot.startsAt,language,patientId,patientName,
          ...confirmation(bookingId),summary,unknowns,state:'scheduled',...calendarEvent}
        reserved.add(slotId)
        calls.register(b)
        console.log('Confirmed intake',intakeId)
        return reply(201,confirmation(bookingId))
      } finally { finish() }
    } catch {
      return error(503,'unavailable')
    }
  }
}
