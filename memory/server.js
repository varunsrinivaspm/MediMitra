import http from 'node:http'
import { timingSafeEqual } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createFollowups } from './followups.js'
import { openStore, MemoryError } from './store.js'
import { createSemanticService } from './semantic-service.js'
import { createDoctorDiscovery, discoveryTool } from '../clinic/doctor-discovery.js'
import { matchingTools } from '../clinic/doctor-matching.js'
import { createMatchedBookings } from '../clinic/matched-bookings.js'

export const demoCredentials = [
  {token:'demo-voice-token',id:'voice-demo',role:'voice',patients:['demo-patient'],syntheticChannels:true},
  {token:'demo-intake-token',id:'intake-demo',role:'intake',patients:['demo-patient'],syntheticChannels:true},
  {token:'demo-doctor-token',id:'doctor-demo',role:'doctor',patients:['demo-patient'],syntheticChannels:true},
  {token:'demo-telegram-token',id:'telegram-demo',role:'telegram',patients:['demo-patient'],syntheticChannels:true}
]
const equal = (a,b) => typeof a==='string' && typeof b==='string' && Buffer.byteLength(a)===Buffer.byteLength(b) &&
  timingSafeEqual(Buffer.from(a),Buffer.from(b))
const string = {type:'string'}
const contextSchema = {type:'object',properties:{patientId:string,encounterId:string,limit:{type:'integer',minimum:1,maximum:100},includeSuperseded:{type:'boolean'}},required:['patientId'],additionalProperties:false}
const updateSchema = {type:'object',properties:{patientId:string,encounterId:string,text:string,requestKey:string,supersedes:string,factKey:string,factValue:string,effectiveOn:string},required:['patientId','text','requestKey'],additionalProperties:false}
const tools = [
  ...matchingTools,
  discoveryTool,
  {name:'book_matched_doctor',description:'Reserve a shortlisted mock doctor slot only after explicit patient confirmation.',
    inputSchema:{type:'object',properties:{patientId:string,intakeId:string,doctorId:string,slotId:string,
      shortlistToken:string,requestKey:string,confirmed:{type:'boolean'}},
      required:['patientId','intakeId','doctorId','slotId','shortlistToken','requestKey','confirmed'],additionalProperties:false}},
  {name:'get_patient_context',description:'Read recent active patient reports and doctor notes for an authorized patient.',inputSchema:contextSchema},
  {name:'get_encounter',description:'Read active entries for one authorized encounter.',inputSchema:{...contextSchema,required:['patientId','encounterId']}},
  {name:'append_patient_update',description:'Append a patient-reported update. Reuse requestKey on retries.',inputSchema:updateSchema},
  {name:'save_doctor_notes',description:'Save an authenticated doctor note.',inputSchema:updateSchema},
  {name:'correct_memory',description:'Append a correction referencing an earlier entry of the same kind.',inputSchema:{...updateSchema,properties:{...updateSchema.properties,kind:{type:'string',enum:['patient_report','doctor_note']}},required:[...updateSchema.required,'supersedes','kind']}}
]
function validate(args,schema) {
  if (!args || typeof args!=='object' || Array.isArray(args) ||
    schema.required.some(k=>args[k]===undefined) || Object.keys(args).some(k=>!schema.properties[k])) throw new MemoryError(400,'invalid_input')
  for (const [k,v] of Object.entries(args)) {
    const p=schema.properties[k]
    if ((p.type==='string' && typeof v!=='string') || (p.type==='integer' && !Number.isInteger(v)) ||
      (p.type==='boolean' && typeof v!=='boolean') || (p.enum && !p.enum.includes(v))) throw new MemoryError(400,'invalid_input')
  }
}
export function createMemoryServer({path,credentials,telegramSecret,telegramBindings={},telegramBotToken,telegramFetch=fetch,discovery=createDoctorDiscovery(),semanticEnabled=false,semanticEmbed}) {
  if (!Array.isArray(credentials) || !credentials.length || credentials.some(c=>!c.token || !c.id ||
    !['voice','telegram','intake','doctor'].includes(c.role) || !Array.isArray(c.patients)) ||
    new Set(credentials.map(c=>c.token)).size!==credentials.length ||
    new Set(credentials.map(c=>c.id)).size!==credentials.length) throw Error('Invalid memory credentials')
  const store=openStore(path)
  const semantic=semanticEnabled?createSemanticService({store,embed:semanticEmbed}):null
  const followups=createFollowups(path)
  const bookings=createMatchedBookings(path)
  const matcher=bookings.matcher
  // Only reports for this encounter can become the spoken handoff. A later
  // attachment, doctor's note or another visit must never replace the intake.
  function doctorVisit(actor,booking) {
    const {patientId,intakeId}=booking
    const {entries}=store.context(actor,{patientId,encounterId:intakeId,limit:100})
    const reports=entries.filter(e=>e.kind==='patient_report')
    const confirmed=reports.findLast(e=>e.source==='telegram' && e.text.startsWith('Patient-confirmed summary: '))
    const intake=reports.findLast(e=>['voice','intake'].includes(e.source) &&
      !e.text.startsWith("Patient's answer to the doctor's question") && !e.text.startsWith('Follow-up call about'))
    return {...booking,language:followups.languageFor(patientId)||'en',
      summary:confirmed?.text.slice('Patient-confirmed summary: '.length) || intake?.text || ''}
  }
  async function invoke(actor,name,args) {
    const tool=tools.find(t=>t.name===name)
    if (!tool) throw new MemoryError(404,'unknown_tool')
    validate(args,tool.inputSchema)
    if(name==='discover_doctors') {
      if(!['voice','intake'].includes(actor.role)) throw new MemoryError(403,'tool_forbidden')
      try { return await discovery.search(args) } catch(e) {
        if(e.status && e.code) throw new MemoryError(e.status,e.code)
        throw e
      }
    }
    if(name==='book_matched_doctor') {
      try { return bookings.book(actor,args) }
      catch(e) { if(e.status && e.code) throw new MemoryError(e.status,e.code); throw e }
    }
    if (name==='match_doctors' || name==='check_doctor_availability') {
      if(!['voice','intake'].includes(actor.role)) throw new MemoryError(403,'tool_forbidden')
      try {
        return name==='match_doctors' ? matcher.match(actor.id,args) : await matcher.availability(actor.id,args)
      } catch(e) {
        if(e.status && e.code) throw new MemoryError(e.status,e.code)
        throw e
      }
    }
    if (name==='get_patient_context' || name==='get_encounter') {
      const context=store.context(actor,args)
      return {...context,language:followups.languageFor(args.patientId)}
    }
    if (name==='correct_memory' && !args.supersedes) throw new MemoryError(400,'invalid_input')
    if (name!=='correct_memory' && args.supersedes) throw new MemoryError(400,'use_correct_memory')
    const kind=name==='save_doctor_notes'?'doctor_note':name==='correct_memory'?args.kind:'patient_report'
    const result=store.append(actor,{...args,kind})
    semantic?.schedule(actor,args.patientId)
    return result
  }
  const server=http.createServer(async(req,res)=>{
    const reply=(status,obj)=>{
      res.writeHead(status,{'Content-Type':'application/json','Cache-Control':'no-store'})
      res.end(obj===undefined?'':JSON.stringify(obj))
    }
    const actor=credentials.find(c=>equal(req.headers.authorization,'Bearer '+c.token))
    async function body(allowEmpty=false){
      let size=0; const chunks=[]
      for await (const chunk of req) {
        size+=chunk.length
        if(size>32768) throw new MemoryError(413,'body_too_large')
        chunks.push(chunk)
      }
      if(allowEmpty&&size===0)return {}
      try { return JSON.parse(Buffer.concat(chunks).toString()) } catch { throw new MemoryError(400,'invalid_json') }
    }
    try {
      const url=new URL(req.url,'http://localhost')
      if(req.method==='GET' && url.pathname==='/health') return reply(200,{ok:true})
      if(req.method==='POST' && url.pathname==='/telegram/webhook') {
        if(!telegramSecret || !equal(req.headers['x-telegram-bot-api-secret-token'],telegramSecret)) return reply(401,{error:'unauthorized'})
        if(!telegramBotToken) return reply(503,{error:'telegram_not_configured'})
        const update=await body(), msg=update?.message
        if(!msg || msg.chat?.type!=='private' || typeof msg.text!=='string' || !Number.isSafeInteger(update.update_id)) return reply(200,{ok:true})
        const binding=telegramBindings[String(msg.chat.id)]
        const telegramActor=credentials.find(c=>c.id===binding?.actorId && c.role==='telegram')
        if(!telegramActor || !telegramActor.patients.includes(binding.patientId)) return reply(403,{error:'unlinked_chat'})
        let answer
        if(msg.text.trim()==='/memory') {
          answer=store.context(telegramActor,{patientId:binding.patientId,limit:8}).entries.map(e=>e.source+': '+e.text).join('\n') || 'No saved updates.'
        } else {
          store.append(telegramActor,{patientId:binding.patientId,text:msg.text,requestKey:'telegram-'+update.update_id})
          answer='Saved to your patient history.'
        }
        const sent=await telegramFetch('https://api.telegram.org/bot'+telegramBotToken+'/sendMessage',{
          method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({chat_id:msg.chat.id,text:answer.slice(0,4000)}),signal:AbortSignal.timeout(8000)
        })
        if(!sent.ok) return reply(503,{error:'telegram_unavailable'})
        return reply(200,{ok:true})
      }
      if(!actor) return reply(401,{error:'unauthorized'})
      if(req.method==='POST' && url.pathname==='/mcp') {
        const rpc=await body()
        if(!rpc || rpc.jsonrpc!=='2.0' || typeof rpc.method!=='string') return reply(400,{jsonrpc:'2.0',id:rpc?.id??null,error:{code:-32600,message:'Invalid request'}})
        if(rpc.id===undefined) return reply(202)
        let result
        try {
          if(rpc.method==='initialize') {
            const supported=['2025-11-25','2025-06-18','2025-03-26','2024-11-05']
            result={protocolVersion:supported.includes(rpc.params?.protocolVersion)?rpc.params.protocolVersion:'2025-03-26',
              capabilities:{tools:{}},serverInfo:{name:'medimitra-memory',version:'1.0.0'}}
          } else if(rpc.method==='ping') result={}
          else if(rpc.method==='tools/list') result={tools}
          else if(rpc.method==='tools/call') {
            try {
              const data=await invoke(actor,rpc.params?.name,rpc.params?.arguments)
              result={content:[{type:'text',text:JSON.stringify(data)}]}
            } catch(e) {
              if(!(e instanceof MemoryError)) throw e
              result={isError:true,content:[{type:'text',text:e.code}]}
            }
          } else return reply(200,{jsonrpc:'2.0',id:rpc.id,error:{code:-32601,message:'Method not found'}})
          return reply(200,{jsonrpc:'2.0',id:rpc.id,result})
        } catch { return reply(200,{jsonrpc:'2.0',id:rpc.id,error:{code:-32603,message:'Internal error'}}) }
      }
      if(req.method==='POST' && url.pathname==='/v1/voice-turns')
        return reply(200,store.turns.snapshot(actor,await body()))
      if(req.method==='POST' && url.pathname==='/v1/voice-turns/read')
        return reply(200,store.turns.read(actor,await body()))
      if(req.method==='POST' && url.pathname==='/v1/voice-turns/candidates')
        return reply(200,store.turns.candidates(actor,await body()))
      if(req.method==='POST' && url.pathname==='/v1/profile') {
        const input=await body(),profile=store.profile(actor,input)
        semantic?.schedule(actor,input.patientId)
        return reply(200,profile)
      }
      if(req.method==='POST' && url.pathname==='/v1/related') {
        if(!semantic)return reply(503,{error:'semantic_disabled'})
        const input=await body()
        if(typeof input?.query!=='string'||!input.query.trim()||input.query.length>500||(input.limit!==undefined&&(!Number.isInteger(input.limit)||input.limit<1||input.limit>15)))return reply(400,{error:'invalid_query'})
        return reply(200,await semantic.related(actor,input))
      }
      if(req.method==='POST' && url.pathname==='/v1/fact-reaffirmations')
        return reply(200,store.confirmations(actor,await body()))
      if(req.method==='POST' && url.pathname==='/v1/revision')
        return reply(200,store.revision(actor,await body()))
      if(req.method==='POST' && url.pathname==='/v1/search')
        return reply(200,store.search(actor,await body()))
      if(req.method==='POST' && url.pathname==='/v1/corrections')
        return reply(200,await invoke(actor,'correct_memory',await body()))
      if(req.method==='POST' && url.pathname==='/v1/doctor-handoffs')
        return reply(200,{entries:store.doctorHandoffs(actor)})
      if(req.method==='POST' && url.pathname==='/v1/patient-language') return reply(200,followups.preference(actor,await body()))
      if(req.method==='POST' && url.pathname==='/v1/followups') {
        const input=await body()
        const job=followups.create(actor,input)
        store.append(actor,{patientId:job.patientId,encounterId:job.encounterId,
          kind:'doctor_note',text:job.instructions,requestKey:'followup-'+job.id})
        return reply(200,job)
      }
      if(req.method==='POST' && url.pathname==='/v1/followups/due') return reply(200,{jobs:followups.due(actor)})
      if(req.method==='POST' && url.pathname==='/v1/followups/status') return reply(200,followups.transition(actor,await body()))
      const matchedRecord=url.pathname.match(/^\/v1\/matched-bookings\/([\w-]+)\/(context|notes|followup|visit)$/)
      if(req.method==='POST' && matchedRecord) {
        try {
          const booking=bookings.findForDoctor(actor,matchedRecord[1])
          if(matchedRecord[2]==='visit') return reply(200,doctorVisit(actor,booking))
          if(matchedRecord[2]==='context') {
            const input=await body(true)
            if(!input||Object.keys(input).some(key=>key!=='includeSuperseded'))throw new MemoryError(400,'invalid_input')
            return reply(200,store.context(actor,{patientId:booking.patientId,includeSuperseded:input.includeSuperseded??false}))
          }
          if(matchedRecord[2]==='followup') {
            const input=await body()
            if(!input || input.confirmed!==true) throw new MemoryError(400,'confirmation_required')
            const job=followups.create(actor,{patientId:booking.patientId,encounterId:booking.intakeId,
              instructions:input.instructions,dueAt:input.dueAt,language:input.language})
            store.append(actor,{patientId:job.patientId,encounterId:job.encounterId,
              kind:'doctor_note',text:job.instructions,requestKey:'followup-'+job.id})
            return reply(200,job)
          }
          const input=await body()
          if(!input || Object.keys(input).some(k=>!['text','requestKey'].includes(k))) throw new MemoryError(400,'invalid_input')
          return reply(200,store.append(actor,{patientId:booking.patientId,encounterId:booking.intakeId,
            kind:'doctor_note',text:input.text,requestKey:input.requestKey}))
        } catch(e) { if(e.status && e.code) throw new MemoryError(e.status,e.code); throw e }
      }
      if(req.method==='POST' && url.pathname==='/v1/matched-bookings/list') {
        const input=await body()
        try { return reply(200,{bookings:bookings.list(actor,input?.patientId).map(b=>doctorVisit(actor,b))}) }
        catch(e) { if(e.status && e.code) throw new MemoryError(e.status,e.code); throw e }
      }
      if(req.method==='POST' && url.pathname==='/v1/recent-intakes') {
        const input=await body()
        const result=store.recentIntakes(actor,{hours:input?.hours??72,limit:input?.limit??30})
        for(const i of result.intakes) i.language=followups.languageFor(i.patientId)||null
        return reply(200,result)
      }
      if(req.method==='POST' && url.pathname==='/v1/doctor-context') {
        if(actor.role!=='doctor') return reply(403,{error:'doctor_required'})
        return reply(200,await invoke(actor,'get_patient_context',await body()))
      }
      if(req.method==='POST' && url.pathname.startsWith('/v1/')) {
        const route={'/v1/context':'get_patient_context','/v1/updates':'append_patient_update','/v1/doctor-notes':'save_doctor_notes','/v1/doctor-discovery':'discover_doctors','/v1/doctor-match':'match_doctors','/v1/doctor-availability':'check_doctor_availability','/v1/matched-bookings':'book_matched_doctor'}[url.pathname]
        if(route) return reply(200,await invoke(actor,route,await body()))
      }
      return reply(404,{error:'not_found'})
    } catch(e) { return reply(e instanceof MemoryError?e.status:503,{error:e instanceof MemoryError?e.code:'unavailable'}) }
  })
  return {server,close:()=>{semantic?.close();bookings.close();followups.close();store.close()}}
}

if(process.argv[1] && import.meta.url===new URL('file://'+process.argv[1]).href) {
  const demo=process.env.DEMO_MEMORY==='1'
  const config=process.env.MEMORY_CREDENTIALS_FILE?JSON.parse(readFileSync(process.env.MEMORY_CREDENTIALS_FILE,'utf8')):null
  if(!demo && !config?.credentials) throw Error('Set MEMORY_CREDENTIALS_FILE with credentials or explicitly enable DEMO_MEMORY=1')
  const {server,close}=createMemoryServer({path:process.env.MEMORY_DB||'memory.sqlite',
    credentials:config?.credentials??(demo?demoCredentials:[]),telegramBindings:config?.telegramBindings,
    telegramSecret:process.env.TELEGRAM_WEBHOOK_SECRET,telegramBotToken:process.env.TELEGRAM_BOT_TOKEN,semanticEnabled:process.env.MEMORY_SEMANTIC==='1'})
  server.listen(Number(process.env.MEMORY_PORT||3003),'127.0.0.1',()=>console.log('[memory] listening on loopback'))
  for(const sig of ['SIGINT','SIGTERM']) process.on(sig,()=>server.close(()=>{close();process.exit(0)}))
}
