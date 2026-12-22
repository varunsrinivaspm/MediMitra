'use strict';
// Bolna custom functions that let the Intake agent book through C during the
// call, so call bookings get C's slot rules, doctor dashboard and briefing.
//   Bolna -> POST /tools/slots -> C GET /slots
//   Bolna -> POST /tools/book  -> C POST /bookings
// Only intakes that voice/ started can book. Results come back as HTTP 200
// with ok:false on failure, because Bolna does not document how it passes
// non-2xx responses to the agent.
const {createHash,timingSafeEqual}=require('node:crypto');
const digest=x=>createHash('sha256').update(x).digest();
const LANGUAGES={en:'English',hi:'Hindi',kn:'Kannada',ta:'Tamil',te:'Telugu'};
const spoken=new Intl.DateTimeFormat('en-IN',{timeZone:'Asia/Kolkata',weekday:'long',day:'numeric',month:'long',hour:'numeric',minute:'2-digit'});
const say=iso=>spoken.format(new Date(iso))+' IST';
const MAX_SLOTS=6;

function unknownList(v){
  const items=Array.isArray(v)?v:typeof v==='string'?v.split(/[,;\n]/):[];
  return items.map(s=>String(s).trim().slice(0,200)).filter(s=>s && !/^(none|nothing|n\/?a|-)$/i.test(s)).slice(0,10);
}

module.exports=function bookingTools(app,{env,fetcher=globalThis.fetch,intakes,onBooking=()=>{}}){
  const clinicUrl=()=>env.CLINIC_URL||'http://127.0.0.1:3002';
  function authorized(req,res){
    const secret=env.VOICE_TOOLS_SECRET;
    if(secret && timingSafeEqual(digest(req.headers.authorization||''),digest('Bearer '+secret))) return true;
    res.status(401).json({error:'unauthorized'});
    return false;
  }
  async function clinic(path,options={}){
    const response=await fetcher(clinicUrl()+path,{...options,redirect:'error',signal:AbortSignal.timeout(8000),
      headers:{'Content-Type':'application/json'}});
    let data={};
    try { data=await response.json(); } catch {}
    return {status:response.status,data};
  }

  app.post('/tools/slots',async(req,res)=>{
    if(!authorized(req,res)) return;
    const {intake_id,language}=req.body||{};
    const record=intakes.get(intake_id);
    if(!record) return res.json({ok:false,error:'unknown_intake'});
    const lang=LANGUAGES[language]?language:'en';
    try {
      const {status,data}=await clinic('/slots?language='+encodeURIComponent(lang));
      if(status!==200 || !Array.isArray(data.slots)) return res.json({ok:false,error:'clinic_unavailable'});
      const slots=data.slots.filter(s=>s && s.slotId && !Number.isNaN(Date.parse(s.startsAt)))
        .sort((a,b)=>Date.parse(a.startsAt)-Date.parse(b.startsAt)).slice(0,MAX_SLOTS)
        .map(s=>({slot_id:s.slotId,doctor:s.doctor,language:s.language||lang,time:say(s.startsAt)}));
      // Remembered so the booking reply can name the doctor and time.
      record.offered=new Map(slots.map(s=>[s.slot_id,{doctor:s.doctor,startsAt:data.slots.find(x=>x.slotId===s.slot_id).startsAt}]));
      if(!slots.length) return res.json({ok:true,slots:[],note:lang==='en'
        ?'No open times right now. Tell the patient they can choose a time later in the chat.'
        :`No ${LANGUAGES[lang]}-speaking doctor has open times. Ask whether an English-speaking doctor is fine, and if so call this again with language "en".`});
      return res.json({ok:true,slots});
    } catch { return res.json({ok:false,error:'clinic_unavailable'}); }
  });

  app.post('/tools/book',async(req,res)=>{
    if(!authorized(req,res)) return;
    const {intake_id,slot_id,language,summary,unknowns}=req.body||{};
    const record=intakes.get(intake_id);
    if(!record) return res.json({ok:false,error:'unknown_intake'});
    if(record.booking) return res.json({ok:true,status:'already_booked',doctor:record.booking.doctor,time:record.booking.startsAt?say(record.booking.startsAt):undefined});
    try {
      const {status,data}=await clinic('/bookings',{method:'POST',body:JSON.stringify({
        intakeId:intake_id,slotId:slot_id,language:LANGUAGES[language]?language:'en',
        ...(record.patientId?{patientId:record.patientId}:{}),
        summary:typeof summary==='string'?summary.trim().slice(0,1000):'',unknowns:unknownList(unknowns)})});
      if((status===200||status===201) && data.status==='confirmed'){
        const offered=record.offered?.get(slot_id)||{};
        record.booking={bookingId:data.bookingId,slotId:slot_id,doctor:offered.doctor,startsAt:offered.startsAt};
        onBooking();
        console.log('[voice] booked during call',intake_id);
        return res.json({ok:true,status:'confirmed',doctor:offered.doctor,time:offered.startsAt?say(offered.startsAt):undefined});
      }
      if(status===409 && data.error==='slot_taken') return res.json({ok:false,error:'slot_taken',note:'That time was just taken. Get the open times again and offer new ones.'})
      if(status===409) return res.json({ok:false,error:'already_booked',note:'This patient already has a booking. Do not book again.'})
      if(status===404) return res.json({ok:false,error:'slot_missing',note:'Use a slot_id from the latest open times.'})
      if(status===400) return res.json({ok:false,error:data.error||'invalid_booking',note:'Check the slot_id, its language and the summary, then try once more.'})
      return res.json({ok:false,error:'clinic_unavailable'});
    } catch { return res.json({ok:false,error:'clinic_unavailable'}); }
  });
};
