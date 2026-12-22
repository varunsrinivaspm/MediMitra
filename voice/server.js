'use strict';
const express = require('express');
const {createHash,timingSafeEqual,randomBytes} = require('node:crypto');
const {bolnaClient,interpretIntake,interpretBriefing,E164} = require('./bolna.js');
const {patientDate} = require('../memory/dates.cjs');
const {intakeJournal} = require('./intake-journal');
const digest = value=>createHash('sha256').update(value).digest('hex');
const sameSecret = (a,b)=>typeof a==='string' && typeof b==='string' && timingSafeEqual(Buffer.from(digest(a)),Buffer.from(digest(b)));
const validId = x => typeof x === 'string' && /^[\w-]{1,100}$/.test(x);
const validText = x => typeof x === 'string' && x.trim().length > 0 && x.length <= 1000;
const LANGUAGE_NAMES = { en: 'English', hi: 'Hindi', kn: 'Kannada', ta: 'Tamil', te: 'Telugu' };

// Normal doctor brief for a possible emergency: what triggered it plus
// everything the patient said before it. Only facts that were reported.
function emergencyBrief({ where, trigger, summary, concern, details, unknowns, language }) {
  const end = s => String(s).trim().replace(/[.\s]+$/, '') + '.';
  const parts = [`Possible emergency reported ${where === 'chat' ? 'in the chat' : 'during the intake call'}; the patient was told to call 108 or 112, or go to the nearest emergency department.`];
  if (trigger) parts.push('What triggered it: ' + end(trigger));
  const said = summary || [concern, details].filter(s => s && String(s).trim()).map(end).join(' ');
  if (said) parts.push((summary ? 'Patient reports: ' : 'Patient said: ') + end(said));
  if (unknowns?.length) parts.push('Still unknown: ' + end(unknowns.join(', ')));
  if (LANGUAGE_NAMES[language]) parts.push(`Patient prefers ${LANGUAGE_NAMES[language]}.`);
  return parts.join(' ').slice(0, 1000);
}

// Doctor brief for a finished intake call that was not an emergency. Only
// facts the call produced.
function intakeBrief({ summary, corrections, unknowns, visitPurpose, inPersonAppointment, language }) {
  const end = s => String(s).trim().replace(/[.\s]+$/, '') + '.';
  const visit = { yes: 'wants an in-person appointment', no: 'does not want an in-person appointment', not_sure: 'is not sure about an in-person appointment' };
  const parts = ['Patient reports: ' + end(summary)];
  if (corrections?.length) parts.push('Corrected during read-back: ' + end(corrections.join(', ')));
  if (unknowns?.length) parts.push('Still unknown: ' + end(unknowns.join(', ')));
  if (visitPurpose) parts.push('Main question: ' + end(visitPurpose));
  if (visit[inPersonAppointment]) parts.push(`The patient ${visit[inPersonAppointment]}; no visit is booked yet.`);
  if (LANGUAGE_NAMES[language]) parts.push(`Patient prefers ${LANGUAGE_NAMES[language]}.`);
  return parts.join(' ').slice(0, 1000);
}

// VOICE_MODE=live places real Bolna calls, only to the test numbers in .env.
// Anything else (the default) keeps the simulated calls.
function liveConfig(env) {
  if ((env.VOICE_MODE || 'mock') !== 'live') return null;
  const required = ['BOLNA_API_KEY','BOLNA_INTAKE_AGENT_ID','BOLNA_BRIEFING_AGENT_ID','TEST_PATIENT_PHONE','TEST_DOCTOR_PHONE'];
  const missing = required.filter(k=>!env[k]);
  if (missing.length) throw new Error('VOICE_MODE=live needs '+missing.join(', '));
  for (const k of ['TEST_PATIENT_PHONE','TEST_DOCTOR_PHONE','BOLNA_FROM_NUMBER'])
    if (env[k] && !E164.test(env[k])) throw new Error(k+' must be in E.164 format, e.g. +919876543210');
  return {
    intakeAgentId: env.BOLNA_INTAKE_AGENT_ID, briefingAgentId: env.BOLNA_BRIEFING_AGENT_ID,
    patientPhone: env.TEST_PATIENT_PHONE, doctorPhone: env.TEST_DOCTOR_PHONE, fromNumber: env.BOLNA_FROM_NUMBER || undefined,
    // Call timeout (5 min) + ringing + Bolna's post-call extraction.
    giveUpMs: Number(env.LIVE_INTAKE_TIMEOUT_MS) || 10*60000,
  };
}

// CALL_ONLY_TO (comma-separated E.164) limits every Bolna call this service
// places: intake, briefing, visit notes, follow-up and scheduled callbacks.
function guardNumbers(bolna, env) {
  const allow = env.CALL_ONLY_TO ? env.CALL_ONLY_TO.split(',').map(s => s.trim()).filter(Boolean) : null;
  if (!allow) return bolna;
  return { ...bolna, placeCall(opts) {
    if (!allow.includes(opts?.to)) return Promise.reject(Object.assign(new Error('number_not_in_CALL_ONLY_TO'), { status: 400 }));
    return bolna.placeCall(opts);
  } };
}

// Doctor brief once the patient has confirmed (or corrected) their summary.
function confirmedBrief({ summary, unknowns, language, patientName, booking }) {
  const end = s => String(s).trim().replace(/[.\s]+$/, '') + '.';
  const parts = [`${patientName ? 'Patient ' + patientName : 'The patient'} confirmed this summary: ` + end(summary)];
  if (unknowns?.length) parts.push('Still unknown: ' + end(unknowns.join(', ')));
  parts.push(booking ? `Booked with ${booking.doctor || 'a doctor'}${booking.startsAt ? ' at ' + booking.startsAt : ''}.` : 'No visit is booked yet.');
  if (LANGUAGE_NAMES[language]) parts.push(`Patient prefers ${LANGUAGE_NAMES[language]}.`);
  return parts.join(' ').slice(0, 1000);
}

function createApp({env=process.env, fetcher=globalThis.fetch, memory, now=Date.now, mockDelayMs=3000, log=console}={}) {
  const live = liveConfig(env);
  // BRIEF_DOCTOR_AFTER_INTAKE=off keeps doctor calls to bookings and emergencies.
  const briefAfterIntake = (env.BRIEF_DOCTOR_AFTER_INTAKE || 'on') !== 'off';
  const bolna = live ? guardNumbers(bolnaClient({apiKey:env.BOLNA_API_KEY, baseUrl:env.BOLNA_API_URL || undefined, fetcher}), env) : null;
  if (memory === undefined) {
    memory = env.MEMORY_URL
      ? import('../memory/client.js').then(({memoryClient})=>memoryClient({url:env.MEMORY_URL,token:env.MEMORY_TOKEN,patientId:env.MEMORY_PATIENT_ID}))
      : Promise.resolve(null);
    memory.catch(()=>{}); // Reported per request as memory_unavailable.
  }
  const app = express();
  app.use(express.json({ limit: '16kb' }));
  // Only the clinic may start these calls. The authenticated clinic and
  // booking-specific Telegram watcher can read the confirmed debrief.
  app.use((req,res,next)=>{
    const guarded=req.path.match(/^\/(debriefs|handoffs)(?:\/|$)/i) || (req.method==='POST' && /^\/briefings\/?$/i.test(req.path))
    if(guarded && env.DOCTOR_CALL_SECRET && !sameSecret(req.headers.authorization,'Bearer '+env.DOCTOR_CALL_SECRET))
      return res.status(401).json({error:'unauthorized'})
    next()
  })
  // Post-visit: Doctor Debrief call -> confirmed instructions -> follow-up job
  // -> Patient Follow-up call (worker), using the debrief's names and context.
  app.locals.debriefs = require('./debrief').debriefs(app,{env,live,bolna,fetcher,now,log,mockDelayMs});
  app.locals.followups = require('./followup-worker').followupWorker({env,fetcher,bolna,log,
    contextFor: (patientId, encounterId) => app.locals.debriefs.contextFor(patientId, encounterId)});
  require('./consultation-report')(app,{env,bolna});
  const journal=intakeJournal(env.VOICE_INTAKE_STATE_FILE);
  const intakes = new Map(journal.load().map(record=>[record.intakeId,record]));
  const startingIntakes=new Map();
  function saveIntakes(){
    try{journal.save(intakes);return true;}catch(error){log.error('[voice] intake journal unavailable',error.message);return false;}
  }
  function completeMock(record){
    record.status='complete';
    record.summary=record.concern.toLowerCase().includes('knee')?'Right knee pain since Saturday, worse on stairs.': [record.concern,record.details].filter(Boolean).join('. ');
    record.unknowns=['Medicines'];
  }
  // A crash after submitting a call but before recording its provider ID
  // cannot establish whether it rang. Fail closed instead of auto-redialling.
  for(const record of intakes.values()){
    if(record.status==='pending'&&record.mode==='live'&&!record.executionId)Object.assign(record,{status:'failed',error:'call_status_unknown'});
    if(record.status==='pending'&&record.mode==='mock')completeMock(record);
  }
  if(env.VOICE_INTAKE_STATE_FILE&&!saveIntakes())throw Error('Intake journal could not be initialized');
  const briefings = new Map();
  // Persist provider references so result lookup survives a voice restart.
  const briefingFile=env.BRIEFING_STATE_FILE;
  const fs=require('node:fs');
  if(briefingFile && fs.existsSync(briefingFile)){
    const saved=JSON.parse(fs.readFileSync(briefingFile,'utf8'));
    for(const [id,entry] of Object.entries(saved)) briefings.set(id,{questionsStatus:'pending',questions:[],answers:[],...entry,call:Promise.resolve()});
  }
  function saveBriefings(){
    if(!briefingFile) return;
    const saved=Object.fromEntries([...briefings].filter(([,e])=>e.executionId || e.uncertain)
      .map(([id,e])=>[id,{intakeId:e.intakeId,patientId:e.patientId,executionId:e.executionId,uncertain:e.uncertain,
        questionsStatus:e.questionsStatus,questions:e.questions,answers:e.answers,delivered:e.delivered,doctorRequests:e.doctorRequests,error:e.error}]));
    const temp=briefingFile+'.tmp';
    fs.writeFileSync(temp,JSON.stringify(saved),{mode:0o600});
    fs.renameSync(temp,briefingFile);
  }
  require('./matching-tools.js')(app);
  require('./discovery-tool.js')(app,{env,fetcher});
  require('./book-matched.js')(app,id=>intakes.get(id)?.patientId);
  require('./booking-tools.js')(app, {env, fetcher, intakes, onBooking:saveIntakes});

  // Shared memory scoped to the intake's patient (channel-specific IDs).
  async function memoryFor(patientId) {
    const base = await memory;
    return base && patientId ? base.forPatient(patientId) : base;
  }

  const memoryEnabled = env.VOICE_MEMORY === '1';
  function memoryVariables(record, profile) {
    if (!memoryEnabled || !record.patientId) return {};
    const memoryToken=randomBytes(24).toString('hex');
    record.memoryTokenHash=digest(memoryToken);
    record.memoryOpenedAt = now();
    record.memoryExpires = record.memoryOpenedAt + 30 * 60 * 1000;
    return { memory_session: memoryToken, patient_profile: JSON.stringify(profile?.sections || {}), call_date: patientDate(record.memoryOpenedAt) };
  }

  if (memoryEnabled) require('./memory-tools')(app, {intakes, memoryFor, now});

  function view(record) {
    const out = { intakeId: record.intakeId, status: record.status, mode: record.mode };
    if (record.status === 'complete') {
      out.summary = record.summary; out.unknowns = record.unknowns;
      if (record.possibleEmergency) out.possibleEmergency = true;
      if (record.visitPurpose) out.visitPurpose = record.visitPurpose;
      if (record.inPersonAppointment) out.inPersonAppointment = record.inPersonAppointment;
    }
    if (record.status === 'pending' && record.callEndedAt) out.callEnded = true;
    if (record.booking) out.booking = record.booking; // Booked during the call through C.
    if (record.status === 'failed') out.error = record.error;
    return out;
  }

  async function persistSummary(record){
    if(!record.summaryPending||record.summaryWriting)return record.summaryWriting;
    record.summaryWriting=(async()=>{
      try{
        const shared=await memoryFor(record.patientId);
        if(shared)await shared.update(record.intakeId,record.summary,record.summaryRequestKey);
        record.summaryPending=false;saveIntakes();
      }catch{log.error('[voice] will retry saving call summary to memory',record.intakeId);}
      finally{record.summaryWriting=null;}
    })();
    return record.summaryWriting;
  }

  // Checks Bolna for a pending live intake. A polls every 2 s, so checks are
  // throttled and shared between concurrent requests.
  function refresh(record) {
    if (record.checking) return record.checking;
    if (now() - (record.checkedAt || 0) < 1500) return Promise.resolve();
    record.checking = (async()=>{
      try {
        const result = interpretIntake(await bolna.getExecution(record.executionId));
        if (record.status !== 'pending') return;
        if (result.callEnded && !record.callEndedAt) { record.callEndedAt = now(); log.log('[voice] call ended, waiting for Bolna summary', record.intakeId); }
        if (result.state === 'complete') {
          Object.assign(record, {status:'complete', summary:result.summary, unknowns:result.unknowns,
            corrections:result.corrections, possibleEmergency:result.possibleEmergency,
            visitPurpose:result.visitPurpose, inPersonAppointment:result.inPersonAppointment,
            summaryPending:true,summaryRequestKey:'call-'+digest(record.executionId)});
          saveIntakes();
          await persistSummary(record);
          log.log('[voice] intake complete', record.intakeId, record.callEndedAt ? `(summary ${Math.round((now()-record.callEndedAt)/1000)}s after hang-up)` : '');
          if (result.possibleEmergency) briefEmergency(record.intakeId, emergencyBrief({ where: 'call',
            trigger: result.emergencyReason, summary: result.stoppedEarly ? '' : result.summary,
            concern: record.concern, details: record.details, unknowns: result.unknowns, language: record.language }))
            .catch(() => {}); // Logged inside; the patient's status is not held up.
          // Every other finished intake also briefs the doctor, booked or not.
          // A booking made during the call is briefed by the clinic instead.
          // Telegram briefs once the patient confirms the summary (/handoffs).
          else if (briefAfterIntake && !record.booking && record.channel !== 'telegram') placeBriefing('intake-' + record.intakeId, record.intakeId,
            intakeBrief({ ...result, language: record.language }), record.patientId)
            .catch(() => {}); // Logged inside.
        } else if (result.state === 'failed') {
          Object.assign(record, {status:'failed', error:result.error});saveIntakes();
          log.log('[voice] intake failed', record.intakeId, result.error);
        }
      } catch (err) {
        log.error('[voice] execution check failed', record.intakeId, err.message);
      } finally {
        record.checkedAt = now();
        record.checking = null;
        if (record.status === 'pending' && now() - record.startedAt > live.giveUpMs){
          Object.assign(record, {status:'failed', error:'timeout'});saveIntakes();
        }
      }
    })();
    return record.checking;
  }

  let intakeTimer=null,polling=false;
  async function pollIntakes(){
    if(polling)return;
    polling=true;
    try{for(const record of intakes.values()){
      if(live&&record.mode==='live'&&record.status==='pending'&&record.executionId)await refresh(record);
      else if(record.summaryPending)await persistSummary(record);
    }}finally{polling=false;}
  }
  app.locals.intakePoller={poll:pollIntakes,start:()=>{if(!intakeTimer){intakeTimer=setInterval(()=>void pollIntakes(),5000);intakeTimer.unref();}},stop:()=>{if(intakeTimer)clearInterval(intakeTimer);intakeTimer=null;}};

  app.get('/health', (_, res) => res.json({ ok: true, mode: live ? 'live' : 'mock' }));

  app.post('/intakes', async (req, res) => {
    const { intakeId, concern, details, language, consent, patientId, channel } = req.body || {};
    if (!validId(intakeId) || !validText(concern) || !validText(language) || typeof consent !== 'boolean' || (details != null && typeof details !== 'string') || (patientId != null && !validId(patientId))) {
      return res.status(400).json({ error: 'invalid_input' });
    }
    while(startingIntakes.has(intakeId)){
      const pending=startingIntakes.get(intakeId);
      if(pending.patientId!==patientId)return res.status(409).json({error:'intake_patient_mismatch'});
      await pending.promise;
    }
    let release;
    const reservation={patientId,promise:new Promise(resolve=>{release=resolve;})};
    startingIntakes.set(intakeId,reservation);
    try{
      const existing = intakes.get(intakeId);
      if (existing && existing.patientId !== patientId) return res.status(409).json({error:'intake_patient_mismatch'});
      // Retries never redial, except after a live call that failed.
      if(consent&&(existing?.error==='call_status_unknown'||(existing?.error==='timeout'&&existing.executionId)))return res.status(502).json({error:'call_status_unknown'});
      if (consent && existing && existing.status !== 'failed') return res.status(202).json(view(existing));
      let profile;
      try {
        const shared=await memoryFor(patientId);
        if (memoryEnabled && patientId && shared) profile=await shared.profile();
        if (shared && patientId) await shared.setLanguage?.(language).catch(()=>{});
        if(shared) {
          const report=[concern,details].filter(Boolean).join('. ');
          await shared.update(intakeId,report,'intake-'+digest(intakeId+'\n'+report));
        }
      } catch { return res.status(503).json({error:'memory_unavailable'}); }
      if (!consent) {
        const record = { intakeId, patientId, status: 'complete', mode: 'text', summary: (details?.trim() || concern).trim(), unknowns: [], concern, language, channel };
        intakes.set(intakeId, record);
        if(!saveIntakes())return res.status(503).json({error:'intake_journal_unavailable'});
        return res.status(202).json(view(record));
      }
      if (live) {
        const record = { intakeId, patientId, status: 'pending', mode: 'live', startedAt: now(), concern, details, language, channel };
        intakes.set(intakeId, record);
        const userData={intake_id:intakeId,concern:concern.trim(),details:(details||'').trim(),language,...memoryVariables(record,profile)};
        if(!saveIntakes()){intakes.delete(intakeId);return res.status(503).json({error:'intake_journal_unavailable'});}
        try {
          record.executionId = await bolna.placeCall({
            agentId: live.intakeAgentId, to: live.patientPhone, from: live.fromNumber, language,
            userData,
          });
        } catch (err) {
          if(err.uncertain||err.status>=500){Object.assign(record,{status:'failed',error:'call_status_unknown'});saveIntakes();return res.status(502).json({error:'call_status_unknown'});}
          intakes.delete(intakeId);saveIntakes();
          log.error('[voice] intake call not started', intakeId, err.message, err.detail || '');
          return res.status(502).json({ error: 'call_not_started' });
        }
        saveIntakes();
        log.log('[voice] intake call queued', intakeId);
        return res.status(202).json(view(record));
      }
      const record = { intakeId, patientId, status: 'pending', mode: 'mock', concern, details, language, channel };
      intakes.set(intakeId, record);
      if(!saveIntakes())return res.status(503).json({error:'intake_journal_unavailable'});
      log.log('[voice] intake', intakeId, 'mock');
      setTimeout(() => {
        if (intakes.get(intakeId) !== record || record.status !== 'pending') return;
        completeMock(record);saveIntakes();
      }, mockDelayMs).unref?.();
      res.status(202).json(view(record));
    }finally{startingIntakes.delete(intakeId);release();}
  });

  // Normalized provider callback. A Bolna webhook adapter must authenticate the
  // provider and translate its payload before calling this endpoint. Live mode
  // polls Bolna instead, so port 3001 can stay on loopback.
  app.post('/callbacks/completed',async(req,res)=>{
    const secret=env.VOICE_CALLBACK_SECRET;
    if(!secret || !sameSecret(req.headers.authorization,'Bearer '+secret))
      return res.status(401).json({error:'unauthorized'});
    const {intakeId,callId,summary}=req.body||{};
    if(!validId(intakeId)||!validId(callId)||!validText(summary)||!intakes.has(intakeId))
      return res.status(400).json({error:'invalid_callback'});
    try {
      const shared=await memoryFor(intakes.get(intakeId).patientId);
      if(!shared) return res.status(503).json({error:'memory_unavailable'});
      await shared.update(intakeId,summary,'call-'+digest(callId));
      const record=intakes.get(intakeId);
      record.status='complete'; record.summary=summary;saveIntakes();
      return res.json({ok:true});
    } catch { return res.status(503).json({error:'memory_unavailable'}); }
  });

  app.get('/intakes/:id', async (req, res) => {
    const record = intakes.get(req.params.id);
    if (!record) return res.status(404).json({ error: 'not_found' });
    if (live && record.mode === 'live' && record.status === 'pending' && record.executionId) await refresh(record);
    else if(record.summaryPending)await persistSummary(record);
    res.json(view(record));
  });

  // One doctor call per key (booking ID, or emergency-<intakeId>). Concurrent
  // retries share the same attempt. Resolves to the status for C's contract.
  function placeBriefing(key, intakeId, brief, patientId) {
    if (!live) {
      if (!briefings.has(key)) {
        const entry = { intakeId, brief, patientId, questionsStatus: 'pending', questions: [], answers: [] };
        briefings.set(key, entry);
        log.log('[voice] simulated briefing', key);
        // The simulated doctor asks about whatever the brief lists as unknown.
        setTimeout(() => { entry.questionsStatus = 'complete'; entry.questions = mockQuestions(brief); }, mockDelayMs).unref?.();
      }
      return Promise.resolve({ status: 'simulated', mode: 'mock' });
    }
    let entry = briefings.get(key);
    if (!entry) {
      entry = { intakeId, brief, patientId, questionsStatus: 'pending', questions: [], answers: [] };
      entry.call = bolna.placeCall({
        agentId: live.briefingAgentId, to: live.doctorPhone, from: live.fromNumber,
        userData: { booking_id: key, brief },
      }).then(id => { entry.executionId = id; saveBriefings(); log.log('[voice] briefing call queued', key); }, err => {
        if (!err.uncertain) briefings.delete(key);
        else { entry.uncertain = true; entry.questionsStatus = 'failed'; saveBriefings(); }
        log.error('[voice] briefing call not started', key, err.message, err.detail || '');
        throw err;
      });
      entry.call.catch(()=>{});
      briefings.set(key, entry);
    }
    if(entry.uncertain) return Promise.reject(Object.assign(new Error('briefing_status_unknown'),{uncertain:true}));
    return entry.call.then(() => ({ status: 'queued', mode: 'live' }));
  }

  // Questions the doctor asked on the briefing call that the brief could not
  // answer. The patient channel (Telegram) asks the patient and posts back.
  function mockQuestions(brief) {
    const unknown = /Unknown: ([^.]+)\./i.exec(brief || '');
    return unknown ? unknown[1].split(',').map(s => s.trim()).filter(Boolean).slice(0, 5)
      .map(u => `The doctor asked about "${u}". What can you tell them?`) : [];
  }
  function refreshBriefing(entry) {
    if (!live || entry.questionsStatus !== 'pending' || !entry.executionId) return Promise.resolve();
    if (entry.checking) return entry.checking;
    if (now() - (entry.checkedAt || 0) < 15000) return Promise.resolve();
    entry.checking = (async () => {
      try {
        const result = interpretBriefing(await bolna.getExecution(entry.executionId));
        if (result.state === 'complete') Object.assign(entry, { questionsStatus: 'complete', questions: result.questions,
          delivered: result.delivered, doctorRequests: result.doctorRequests });
        else if (result.state === 'failed') Object.assign(entry, { questionsStatus: 'failed', error: result.error });
        if (result.state !== 'pending') saveBriefings();
      } catch (err) {
        log.error('[voice] briefing check failed', err.message);
      } finally { entry.checkedAt = now(); entry.checking = null; }
    })();
    return entry.checking;
  }
  // One view for the doctor dashboard (delivered, doctorRequests) and the
  // patient channel (questions, answers).
  const briefingView = (key, e) => ({ bookingId: key, ...(e.executionId ? { executionId: e.executionId } : {}),
    status: e.questionsStatus, delivered: e.delivered ?? null, doctorRequests: e.doctorRequests ?? null,
    questions: e.questions, answers: e.answers.map(({ question, answer }) => ({ question, answer })), ...(e.error ? { error: e.error } : {}) });

  const briefEmergency = (intakeId, brief) => placeBriefing('emergency-' + intakeId, intakeId, brief, intakes.get(intakeId)?.patientId);

  app.post('/briefings', async (req, res) => {
    const { bookingId, intakeId, brief, patientId } = req.body || {};
    if (!validId(bookingId) || !validId(intakeId) || !validText(brief) || (patientId != null && !validId(patientId)))
      return res.status(400).json({ error: 'invalid_input' });
    try {
      return res.status(202).json({ bookingId, ...(await placeBriefing(bookingId, intakeId, brief, patientId || intakes.get(intakeId)?.patientId)) });
    } catch (err) {
      return res.status(502).json({ error: err.uncertain ? 'briefing_status_unknown' : 'briefing_not_started' });
    }
  });

  // status: pending until the call ends and Bolna has extracted the doctor's
  // open questions; complete (questions may be empty) or failed.
  app.get('/briefings/:bookingId', async (req, res) => {
    const entry = validId(req.params.bookingId) && briefings.get(req.params.bookingId);
    if (!entry || !entry.questionsStatus) return res.status(404).json({ error: 'not_found' });
    await refreshBriefing(entry);
    res.json(briefingView(req.params.bookingId, entry));
  });

  // The patient's answers, one or more at a time. Each is saved to the
  // patient's record under the booked intake, so the doctor sees it there.
  // Re-sending the same answer is a no-op; a new answer replaces the old one.
  app.post('/briefings/:bookingId/answers', async (req, res) => {
    const key = req.params.bookingId;
    const entry = validId(key) && briefings.get(key);
    if (!entry || entry.questionsStatus !== 'complete') return res.status(404).json({ error: 'no_open_questions' });
    const answers = req.body?.answers;
    if (!Array.isArray(answers) || !answers.length || answers.length > 5 ||
      !answers.every(a => entry.questions.includes(a?.question) && validText(a?.answer)))
      return res.status(400).json({ error: 'invalid_answers' });
    let saved = true;
    for (const { question, answer } of answers) {
      const text = answer.trim();
      const prior = entry.answers.find(a => a.question === question);
      if (prior?.answer === text && prior.saved) continue;
      let ok = false;
      try {
        const shared = await memoryFor(entry.patientId);
        if (shared && entry.patientId) {
          await shared.update(entry.intakeId, `Patient's answer to the doctor's question "${question}": ${text}`,
            'doctor-q-' + digest(key + '\n' + question + '\n' + text));
          ok = true;
        }
      } catch { log.error('[voice] could not save patient answer to memory', key); }
      saved = saved && ok;
      if (prior) Object.assign(prior, { answer: text, saved: ok });
      else entry.answers.push({ question, answer: text, saved: ok });
    }
    saveBriefings();
    log.log('[voice] patient answered doctor questions', key, entry.answers.length + '/' + entry.questions.length);
    res.json({ ...briefingView(key, entry), savedToRecord: saved });
  });

  // The patient confirmed (or corrected) their summary in Telegram: call the
  // doctor with it now, once per intake, booked or not. The key matches the
  // post-call briefing so the bot's question watcher finds it. The summary
  // itself is already on the patient's record for the doctor page.
  app.post('/handoffs', async (req, res) => {
    const { intakeId, encounterId, patientId, summary, unknowns, language, patientName, booking } = req.body || {};
    const optionalText = (x, max) => x == null || (typeof x === 'string' && x.length <= max);
    if (!validId(intakeId) || (encounterId != null && !validId(encounterId)) || (patientId != null && !validId(patientId)) ||
      !validText(summary) || (unknowns != null && !(Array.isArray(unknowns) && unknowns.length <= 10 && unknowns.every(validText))) ||
      !optionalText(language, 10) || !optionalText(patientName, 60) || (booking != null && typeof booking !== 'object'))
      return res.status(400).json({ error: 'invalid_input' });
    const key = 'intake-' + intakeId;
    const brief = confirmedBrief({ summary, unknowns, language, patientName,
      booking: booking && { doctor: optionalText(booking.doctor, 100) ? booking.doctor : '', startsAt: optionalText(booking.startsAt, 40) ? booking.startsAt : '' } });
    if (!briefAfterIntake) return res.status(202).json({ bookingId: key, status: 'skipped' });
    try {
      const result = await placeBriefing(key, encounterId || intakeId, brief, patientId);
      log.log('[voice] doctor handoff', key, result.status);
      return res.status(202).json({ bookingId: key, ...result });
    } catch (err) {
      return res.status(502).json({ error: err.uncertain ? 'briefing_status_unknown' : err.message === 'number_not_in_CALL_ONLY_TO' ? err.message : 'briefing_not_started' });
    }
  });

  // A and the Telegram bot call this when the chat stops for a possible
  // emergency. The doctor gets a normal briefing call with what triggered it
  // and everything the patient said before. Once per intake, shared with an
  // emergency found during the intake call.
  app.post('/emergencies', async (req, res) => {
    const { intakeId, patientId, concern, details, trigger, language } = req.body || {};
    const optionalText = x => x == null || (typeof x === 'string' && x.length <= 1000);
    if (!validId(intakeId) || !validText(concern) || !optionalText(details) || !optionalText(trigger) ||
      (language != null && typeof language !== 'string') || (patientId != null && !validId(patientId)))
      return res.status(400).json({ error: 'invalid_input' });
    const record = intakes.get(intakeId);
    if (record && record.patientId !== patientId) return res.status(409).json({ error: 'intake_patient_mismatch' });
    const done = record?.status === 'complete';
    const brief = emergencyBrief({ where: done && record.mode !== 'text' ? 'call' : 'chat', trigger,
      summary: done ? record.summary : '', concern, details, unknowns: done ? record.unknowns : [],
      language: language || record?.language });
    try {
      return res.status(202).json({ intakeId, ...(await briefEmergency(intakeId, brief)) });
    } catch (err) {
      return res.status(502).json({ error: err.uncertain ? 'briefing_status_unknown' : 'briefing_not_started' });
    }
  });


  // Patient-chosen callback slots (Cal.com) dialled by the Bolna agent.
  const { scheduledCalls } = require('./scheduled-calls');
  const callbacks = scheduledCalls({
    env, bolna, interpret: interpretIntake,
    bookingFor: intakeId => intakes.get(intakeId)?.booking || null,
    onResult: async (rec, result) => {
      const record = rec.intakeId ? intakes.get(rec.intakeId) : null;
      const shared = await memoryFor(record?.patientId);
      if (shared && rec.intakeId && rec.executionId)
        await shared.update(rec.intakeId, result.summary, 'call-' + digest(rec.executionId));
      if (record) Object.assign(record, { summary: result.summary, unknowns: result.unknowns,
        possibleEmergency: result.possibleEmergency });
    },
    contextFor: async intakeId => {
      const record = intakeId ? intakes.get(intakeId) : null;
      if (!record) return {};
      const shared = await memoryFor(record.patientId).catch(() => null);
      const ctx = shared ? await shared.context().catch(() => null) : null;
      const profile = memoryEnabled && record.patientId && shared ? await shared.profile().catch(() => null) : null;
      const history = (ctx?.entries || []).map(e => e.source + ': ' + e.text).join('\n');
      return { summary: record?.summary, concern: record?.concern, language: record?.language, history, ...memoryVariables(record, profile) };
    },
  });
  callbacks.routes(app);
  app.locals.callbacks = callbacks; // Polling starts only when run as the service.
  // Emergency: real numbers only, no simulated ambulance booking.
  const { emergencyRoutes } = require('./emergency');
  emergencyRoutes(app);

  return app;
}

module.exports = { createApp };

if (require.main === module) {
  const app = createApp();
  if (process.env.VOICE_MODE==='live' && !process.env.DOCTOR_CALL_SECRET)
    throw Error('Set DOCTOR_CALL_SECRET on clinic, voice and the Telegram watcher before running live')
  app.locals.intakePoller.start();
  app.locals.callbacks.start();
  app.locals.debriefs.start();
  app.locals.followups.start();
  const mode = (process.env.VOICE_MODE || 'mock') === 'live' ? 'live' : 'mock';
  app.listen(Number(process.env.PORT || 3001), '127.0.0.1', () => console.log(`[voice] ${mode} service ready`));
}
