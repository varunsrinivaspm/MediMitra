'use strict'
const $=id=>document.getElementById(id)
const state={token:'',patientId:'',visits:[],selected:null,view:'overview',demo:false,drafts:new Map(),load:0}
const icon=name=>{
  const svg=document.createElementNS('http://www.w3.org/2000/svg','svg')
  const use=document.createElementNS(svg.namespaceURI,'use')
  use.setAttribute('href','#i-'+name);svg.append(use);svg.setAttribute('aria-hidden','true');return svg
}
function el(tag,cls,text){const node=document.createElement(tag);if(cls)node.className=cls;if(text!==undefined)node.textContent=text;return node}
const dayKey=value=>new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Kolkata',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date(value))
const date=value=>new Intl.DateTimeFormat('en-IN',{timeZone:'Asia/Kolkata',day:'numeric',month:'short',year:'numeric'}).format(new Date(value))
const patient=v=>v.patientId||'demo-patient'
const time=value=>new Intl.DateTimeFormat('en-IN',{timeZone:'Asia/Kolkata',hour:'numeric',minute:'2-digit'}).format(new Date(value))+' IST'
$('today').textContent=date(Date.now())
async function post(path,body,token=state.token){
  const r=await fetch(path,{method:'POST',headers:{'Content-Type':'application/json',Authorization:'Bearer '+token},body:JSON.stringify(body??{})})
  const data=await r.json()
  if(!r.ok)throw Error(data.error||'Request failed')
  return data
}
function empty(target,kind,title,description){
  target.replaceChildren()
  const wrap=el('div','empty'),mark=el('div','empty-icon');mark.append(icon(kind))
  wrap.append(mark,el('strong','',title),el('p','',description));target.append(wrap)
}
function renderList(){
  const now=Date.now(),today=dayKey(now),filter=$('filter').value,q=$('search').value.trim().toLowerCase()
  const booked=state.visits.filter(v=>v.kind!=='intake')
  const upcoming=booked.filter(v=>Date.parse(v.startsAt)>now)
  $('upcoming').textContent=state.token?upcoming.length:'—'
  $('confirmed').textContent=state.token?booked.length:'—'
  $('today-count').textContent=state.token?booked.filter(v=>dayKey(v.startsAt)===today).length:'—'
  const shown=state.visits.filter(v=>(filter==='all'||(filter==='today'?dayKey(v.startsAt)===today:Date.parse(v.startsAt)>now)) &&
    [v.doctorName,patient(v),v.bookingId,v.intakeId].some(x=>String(x||'').toLowerCase().includes(q)))
  const list=$('list');list.replaceChildren()
  if(!shown.length){
    empty(list,'calendar',state.token?'No appointments found':'Workspace is locked',
      state.token?'Appointments appear here when a booking is confirmed. Try another filter if needed.':'Open workspace access to view your appointments.')
    if(state.demo && (!state.patientId || state.patientId==='demo-patient') && !state.visits.length){
      const button=el('button','primary','Create sample visit')
      const feedback=el('p','error');feedback.setAttribute('role','status')
      list.querySelector('.empty').append(button,feedback)
      button.onclick=async()=>{
        button.disabled=true
        try{
          const response=await fetch('workspace/demo-visit',{method:'POST'})
          if(!response.ok)throw Error()
          await reload()
        }catch{feedback.textContent='Could not create a sample visit. Check the demo services.';button.disabled=false}
      }
    }
    return
  }
  for(const v of shown){
    const button=el('button','visit'+(state.selected===v.key?' selected':''));button.type='button'
    button.setAttribute('aria-pressed',String(state.selected===v.key))
    const initial=el('span','initial');initial.append(icon('user'))
    const info=el('span','info')
    info.append(el('strong','','Patient '+patient(v)),el('small','',v.doctorName+' · '+date(v.startsAt)),el('small','',time(v.startsAt)))
    button.append(initial,info,icon('arrow'))
    button.onclick=()=>{state.selected=v.key;renderList();renderDetail(v)}
    list.append(button)
  }
}
function visitCalls(panel,v,path,refreshHistory) {
  const box=el('div','visit-calls')
  const brief=el('button','secondary','Hear patient summary')
  const debrief=el('button','primary','Finish visit and call me')
  const before=el('p','muted'),after=el('p','muted'),outcome=el('div','history-entry')
  const messages=el('div','feedback')
  const actions=el('div','note-actions')
  brief.disabled=debrief.disabled=true
  outcome.hidden=true
  actions.append(brief,debrief)
  box.append(el('div','section-title','Doctor calls'),before,after,outcome,actions,messages)
  panel.append(box)
  let timer,busy=false,completed=false
  const scheduled=r=>date(r.dueAt)+' at '+time(r.dueAt)
  async function check(action) {
    if(busy || !box.isConnected) return
    busy=true
    clearTimeout(timer)
    try {
      if(action) {
        brief.disabled=debrief.disabled=true
        messages.textContent='Requesting call…'
        const r=await post(path+'/'+action)
        messages.textContent=r.status==='simulated'?'Simulated call. No phone will ring.':'Doctor call queued.'
      }
      const [b,d]=await Promise.all([post(path+'/briefing-result'),post(path+'/debrief-result')])
      if(!box.isConnected) return
      const finished=!['scheduled','failed'].includes(d.status) || d.error
      brief.hidden=Boolean(finished) || !['scheduled','failed'].includes(b.status) || !!b.error
      debrief.hidden=Boolean(finished)
      actions.hidden=brief.hidden && debrief.hidden
      brief.disabled=debrief.disabled=!v.summary
      if(!v.summary) messages.textContent='Waiting for an intake summary for this visit.'
      before.hidden=Boolean(finished) && b.status==='scheduled'
      before.textContent='Briefing · '+(b.status==='scheduled'?scheduled(b):
        b.delivered===true?'Delivered':b.delivered===false?'Delivery unconfirmed':b.status)
      if(b.doctorRequests) before.append(el('p','',b.doctorRequests))
      const labels={pending:'Waiting for the doctor to confirm',dispatching:'Calling the doctor…',
        saving:'Saving the confirmed outcome…',needs_review:'Review required. No instructions shared.',
        unknown:'Call status unknown. Check Bolna before retrying.',failed:'Call failed. Check the call record.',
        complete:'Confirmed and saved'}
      after.textContent='Post-visit · '+(d.status==='scheduled'?scheduled(d):labels[d.status]||d.status)
      if(d.status==='complete') {
        outcome.hidden=false
        outcome.textContent=d.instructions
        if(d.followup?.status==='scheduled')
          outcome.append(el('p','muted','Follow-up scheduled for '+date(d.followup.dueAt)+' at '+time(d.followup.dueAt)))
        messages.textContent=''
        if(!completed) refreshHistory()
        completed=true
        return
      }
      if(d.error) messages.textContent=d.error.replaceAll('_',' ')
      if(['needs_review','unknown'].includes(d.status) || (d.status==='failed' && d.error)) return
      timer=setTimeout(()=>check(),b.status==='pending' || d.status!=='scheduled'?5000:15000)
    } catch(err) {
      messages.textContent=err.message==='debrief_not_configured'?'Configure the Doctor Debrief agent in voice/.env.':
        err.message==='summary_missing'?'No summary for this visit yet.':'Unable to check the call. '+err.message.replaceAll('_',' ')
      timer=setTimeout(()=>check(),10000)
    } finally {busy=false}
  }
  brief.onclick=()=>check('brief')
  debrief.onclick=()=>check('debrief')
  check()
}
function renderDetail(v){
  const panel=$('detail');panel.replaceChildren()
  if(!v){empty(panel,'file','Select an appointment','Choose a visit to review its history and record a consultation note.');return}
  if(v.kind==='intake'){renderIntake(panel,v);return}
  const top=el('div','detail-top');top.append(el('div','eyebrow','PATIENT HANDOFF'),el('span','badge','Confirmed'))
  panel.append(top,el('h2','detail-title','Patient '+patient(v)))
  const meta=el('div','detail-meta');meta.append(icon('calendar'),document.createTextNode(v.doctorName+' · '+date(v.startsAt)+' · '+time(v.startsAt)))
  panel.append(meta,el('div','divider'))
  panel.append(el('div','section-title','Visit details'),el('p','muted','Intake '+v.intakeId+' · Booking '+v.bookingId))
  if(v.summary)panel.append(el('div','history-entry',v.summary))
  if(v.unknowns?.length)panel.append(el('p','muted','To clarify: '+v.unknowns.join(', ')))
  const path=v.kind==='matched'?'matched-bookings/'+v.bookingId:'bookings/'+v.bookingId
  const history=el('div')
  visitCalls(panel,v,path,refreshHistory)
  panel.append(el('div','divider'),el('div','section-title','Shared patient history'))
  const includeCorrected=el('input');includeCorrected.type='checkbox'
  const toggle=el('label','muted history-toggle',' Include corrected historical reports');toggle.prepend(includeCorrected);panel.append(toggle)
  panel.append(history)
  let historyGeneration=0
  async function refreshHistory(){
    const generation=++historyGeneration
    history.replaceChildren(el('p','muted','Loading history…'))
    try{
      const data=await post(path+'/context',includeCorrected.checked?{includeSuperseded:true}:{})
      if(generation!==historyGeneration||!history.isConnected)return
      history.replaceChildren()
      if(!data.entries.length)history.append(el('p','muted','No shared history yet.'))
      for(const entry of data.entries){
        const item=el('div','history-entry'+(entry.superseded?' corrected-entry':''))
        const label=entry.kind==='doctor_note'?'Clinician note':'Patient report'
        const meta=[label,entry.source,'Recorded '+date(entry.createdAt)]
        if(entry.effectiveOn)meta.push('Effective '+date(entry.effectiveOn+'T00:00:00+05:30'))
        if(entry.superseded)meta.push('Corrected — historical')
        item.append(el('small','',meta.join(' · ')),document.createTextNode(entry.text))
        history.append(item)
      }
    }catch{if(generation===historyGeneration&&history.isConnected)history.replaceChildren(el('p','error','History unavailable or access denied.'))}
  }
  includeCorrected.onchange=refreshHistory;refreshHistory()
  panel.append(el('div','divider'),el('div','section-title','Consultation note'))
  const form=el('form'),note=el('textarea');note.required=true;note.maxLength=1000
  note.placeholder='Record your consultation notes…';note.setAttribute('aria-label','Consultation note')
  const draft=state.drafts.get(v.key)??{text:'',key:crypto.randomUUID()}
  state.drafts.set(v.key,draft);note.value=draft.text
  note.oninput=()=>{draft.text=note.value;draft.key=crypto.randomUUID()}
  const actions=el('div','note-actions'),save=el('button','primary','Save note'),feedback=el('span','feedback')
  save.type='submit';feedback.setAttribute('role','status');actions.append(save,feedback);form.append(note,actions);panel.append(form)
  form.onsubmit=async e=>{
    e.preventDefault();save.disabled=true;feedback.textContent='Saving…'
    try{
      await post(path+'/notes',{text:note.value,requestKey:draft.key})
      draft.text='';draft.key=crypto.randomUUID();note.value='';feedback.textContent='Note saved.'
      await refreshHistory()
    }catch{feedback.textContent='Could not save or refresh. Check access and retry.'}
    finally{save.disabled=false}
  }
  if(v.kind==='matched'){
    panel.append(el('div','divider'),el('div','section-title','Schedule patient follow-up'))
    const followup=el('form','followup-form'),instructions=el('textarea'),due=el('input'),language=el('select')
    instructions.required=true;instructions.maxLength=4000
    instructions.placeholder='Confirmed medications, next steps and check-in questions'
    instructions.setAttribute('aria-label','Follow-up instructions')
    due.type='datetime-local';due.required=true;due.setAttribute('aria-label','Follow-up time (IST)')
    const dueLabel=el('label','followup-field','Follow-up time (IST)');dueLabel.append(due)
    language.setAttribute('aria-label','Patient language')
    const languageLabel=el('label','followup-field','Patient language');languageLabel.append(language)
    for(const [code,name] of [['en','English'],['ta','Tamil'],['te','Telugu'],['hi','Hindi'],['kn','Kannada']]){
      const option=el('option','',name);option.value=code;language.append(option)
    }
    const confirm=el('input');confirm.type='checkbox';confirm.required=true
    const label=el('label','followup-confirm','I confirm these instructions and follow-up time');label.prepend(confirm)
    const submit=el('button','primary','Save and schedule');submit.type='submit'
    const status=el('p','feedback');status.setAttribute('role','status')
    const fields=el('div','followup-fields');fields.append(dueLabel,languageLabel)
    followup.append(instructions,fields,label,submit,status);panel.append(followup)
    followup.onsubmit=async event=>{
      event.preventDefault();submit.disabled=true
      try {
        const job=await post(path+'/followup',{instructions:instructions.value,
          dueAt:new Date(due.value+'+05:30').toISOString(),language:language.value,confirmed:confirm.checked})
        status.textContent='Follow-up '+job.status+' for '+date(job.dueAt)+' · '+time(job.dueAt)
      } catch {status.textContent='Could not schedule. Check the time and existing follow-up.'}
      finally {submit.disabled=false}
    }
  }
}
async function fetchWorkspace(token,patientId){
  const [matched,legacy,recent]=await Promise.all([post('matched-bookings/list',{patientId:patientId||undefined},token),post('workspace/legacy',{patientId:patientId||undefined},token),
    post('recent-intakes',{},token).catch(()=>({intakes:[]}))])
  const visits=[...matched.bookings.map(b=>({...b,kind:'matched',key:'m-'+b.bookingId})),
    ...legacy.bookings.map(b=>({...b,doctorName:b.doctor,kind:'legacy',key:'l-'+b.bookingId}))]
    .sort((a,b)=>Date.parse(a.startsAt)-Date.parse(b.startsAt))
  // Confirmed intake summaries that have no booking yet, newest first.
  const booked=new Set(visits.map(v=>String(v.intakeId||'').replace(/-r\d+$/,'')))
  const intakes=(recent.intakes||[]).filter(i=>!booked.has(i.intakeId) && (!patientId || i.patientId===patientId))
    .map(i=>({...i,kind:'intake',key:'i-'+i.intakeId,startsAt:i.confirmedAt,doctorName:'Not booked yet'}))
  return [...intakes,...visits]
}
function intakeCalls(panel,v){
  const box=el('div','visit-calls')
  const before=el('p','muted','Briefing call · checking…'),after=el('p','muted'),outcome=el('div','history-entry')
  const notes=el('button','primary','Call me for visit notes'),messages=el('div','feedback'),actions=el('div','note-actions')
  outcome.hidden=true;actions.append(notes)
  box.append(el('div','section-title','Doctor calls'),before,after,outcome,actions,messages)
  panel.append(box)
  let timer,busy=false
  const base='intakes/'+v.intakeId
  const labels={not_started:'Not requested yet. Tap the button or send /callback in the doctor Telegram chat.',pending:'Waiting for the doctor to confirm',
    dispatching:'Calling the doctor…',saving:'Saving the confirmed notes…',needs_review:'Review required. Nothing was shared.',
    failed:'Call failed. Check the call record.',complete:'Confirmed and saved'}
  async function check(start){
    if(busy || !box.isConnected) return
    busy=true;clearTimeout(timer)
    try{
      if(start){notes.disabled=true;messages.textContent='Requesting call…'
        const r=await post(base+'/visit-notes',{patientId:v.patientId})
        messages.textContent=r.status==='simulated'?'Simulated call. No phone will ring.':'Calling you for visit notes.'}
      const [b,d]=await Promise.all([post(base+'/briefing-result',{patientId:v.patientId}),post(base+'/visit-notes-result',{patientId:v.patientId})])
      if(!box.isConnected) return
      before.textContent='Briefing call · '+(b.status==='not_started'?'not placed':b.status==='complete'?(b.delivered===false?'delivery unconfirmed':'done'):b.status)
      if(b.questions?.length) before.append(el('p','','Your questions for the patient: '+b.questions.join(' ')))
      after.textContent='Visit notes · '+(labels[d.status]||d.status)
      notes.hidden=d.status!=='not_started' && d.status!=='failed';notes.disabled=false
      if(d.status==='complete'){
        outcome.hidden=false;outcome.textContent=d.instructions
        if(d.followup?.status==='scheduled') outcome.append(el('p','muted','Patient check-in (call and Telegram) on '+date(d.followup.dueAt)+' at '+time(d.followup.dueAt)))
        messages.textContent='';return
      }
      if(d.error) messages.textContent=d.error.replaceAll('_',' ')
      timer=setTimeout(()=>check(),['pending','dispatching','saving'].includes(d.status) || b.status==='pending'?5000:15000)
    }catch(err){messages.textContent='Unable to check the calls. '+err.message.replaceAll('_',' ');notes.disabled=false;timer=setTimeout(()=>check(),10000)}
    finally{busy=false}
  }
  notes.onclick=()=>check(true)
  check()
}
function renderIntake(panel,v){
  const top=el('div','detail-top');top.append(el('div','eyebrow','NEW PATIENT SUMMARY'),el('span','badge','Not booked'))
  panel.append(top,el('h2','detail-title','Patient '+patient(v)))
  const meta=el('div','detail-meta');meta.append(icon('clock'),document.createTextNode('Confirmed by the patient · '+date(v.confirmedAt)+' · '+time(v.confirmedAt)))
  panel.append(meta,el('div','divider'),el('div','section-title','Patient-confirmed summary'),el('div','history-entry',v.summary),
    el('p','muted','Intake '+v.intakeId))
  intakeCalls(panel,v)
  panel.append(el('div','divider'),el('div','section-title','This intake on the shared record'))
  for(const entry of v.entries||[]){
    const item=el('div','history-entry')
    item.append(el('small','',(entry.kind==='doctor_note'?'doctor note':entry.source)+' · '+date(entry.createdAt)+' '+time(entry.createdAt)),document.createTextNode(entry.text))
    panel.append(item)
  }
}
async function reload(showError=true){
  if(!state.token){renderList();return}
  const generation=++state.load
  try{
    const visits=await fetchWorkspace(state.token,state.patientId)
    if(generation!==state.load)return
    const prior=state.visits.find(v=>v.key===state.selected)
    state.visits=visits
    const selected=visits.find(v=>v.key===state.selected)
    if(selected && (prior?.summary!==selected.summary || (selected.kind==='intake' && prior?.entries?.length!==selected.entries?.length))) renderDetail(selected)
    if(!visits.some(v=>v.key===state.selected)){
      state.selected=visits[0]?.key??null;renderDetail(visits[0])
    }
    renderList()
  }catch{if(showError) $('list').replaceChildren(el('p','error','Workspace unavailable. Check access and refresh.'))}
}
async function openWorkspace(token,patientId){
  const visits=await fetchWorkspace(token,patientId)
  state.token=token;state.patientId=patientId;state.visits=visits;state.selected=visits[0]?.key??null
  state.drafts.clear();state.load++
  $('access-label').textContent=state.demo && token==='demo-doctor-token'?'Demo workspace':'Workspace access'
  renderList();renderDetail(visits[0])
}
$('access').onclick=()=>{
  $('patient-id').value=state.patientId||'';$('doctor-token').value='';$('access-error').textContent=''
  $('access-dialog').showModal()
}
$('cancel').onclick=()=>$('access-dialog').close()
$('access-form').onsubmit=async e=>{
  e.preventDefault();$('access-error').textContent=''
  try{await openWorkspace($('doctor-token').value,$('patient-id').value.trim());$('doctor-token').value='';$('access-dialog').close()}
  catch{$('access-error').textContent='Access denied or clinic unavailable.'}
}
$('demo-access').onclick=()=>{$('doctor-token').value='demo-doctor-token';$('patient-id').value='demo-patient'}
$('refresh').onclick=()=>reload()
$('search').oninput=renderList;$('filter').onchange=renderList
for(const button of document.querySelectorAll('.nav'))button.onclick=()=>{
  state.view=button.dataset.view
  for(const b of document.querySelectorAll('.nav'))b.classList.toggle('active',b===button)
  const label=state.view==='overview'?'Overview':'Appointments'
  $('crumb').textContent=label;$('page-title').textContent=state.view==='overview'?'Clinic overview':'Appointments'
  $('page-subtitle').textContent=state.view==='overview'?'Manage appointments and review patient handoffs in one place.':'Review the schedule and open a patient handoff.'
  document.querySelector('.metrics').hidden=state.view!=='overview'
}
renderList();renderDetail(null)
fetch('workspace/config').then(r=>r.json()).then(async config=>{
  state.demo=config.demo===true;$('demo-access').hidden=!state.demo
  if(state.demo)await openWorkspace('demo-doctor-token','')
}).catch(()=>{})
setInterval(()=>reload(false),15000)
