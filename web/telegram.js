'use strict';
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const media = require('./patient-media');
const {patientDate}=require('../memory/dates.cjs');
// Telegram patient channel (long polling, no public URL needed).
// Runs the same intake as the web chat by calling this server's own routes
// (/ai/*, /voice/*, /clinic/*), so fixtures, proxying and logs are shared.
// Enabled when TELEGRAM_BOT_TOKEN is set. Synthetic patients only.

const API_BASE = process.env.TELEGRAM_API_BASE || 'https://api.telegram.org';
const POLL_TIMEOUT_S = 25;

const LANGS = [
  { code: 'en', label: 'English' },
  { code: 'hi', label: 'हिन्दी Hindi' },
  { code: 'kn', label: 'ಕನ್ನಡ Kannada' },
  { code: 'ta', label: 'தமிழ் Tamil' },
  { code: 'te', label: 'తెలుగు Telugu' },
];
const LANG_NAME = Object.fromEntries(LANGS.map((l) => [l.code, l.label.split(' ').pop()]));
const RED_FLAGS = /(chest pain|can'?t breathe|cannot breathe|difficulty breathing|unconscious|fainted|seizure|heavy bleeding|bleeding a lot|stroke|face droop|suicid|kill myself|overdose)/i;
const POLL_MS = 2000;
const DOCTOR_NOTE_POLL_MS = Number(process.env.DOCTOR_NOTE_POLL_MS) || 20000;
const EMERGENCY_BRIEF_DELAY_MS = Number(process.env.EMERGENCY_BRIEF_DELAY_MS) || 60000;
const SCHEDULED_POLL_MS = 5000; // loopback only, so cheap
const POLL_LIMIT_MS = { live: 5 * 60 * 1000, mock: 60 * 1000, text: 60 * 1000 };
// Doctor chats (comma-separated Telegram chat IDs). Those chats get new
// patient summaries and can send /callback to record visit notes by phone.
const doctorChats = () => new Set(String(process.env.DOCTOR_TELEGRAM_IDS || '').split(',').map((s) => s.trim()).filter(Boolean));
const CHECKIN_IDLE_MS = Number(process.env.CHECKIN_IDLE_MS) || 10 * 60e3;
const HANDOFFS_FILE = process.env.HANDOFFS_FILE || path.join(__dirname, '.handoffs.json');

class Stopped extends Error {}

function start({ port, aiEnabled }) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token) return null;
  const local = `http://127.0.0.1:${port}`;
  const allowedChat=process.env.TELEGRAM_ALLOWED_CHAT_ID;
  const chatAllowed=id=>!allowedChat||String(id)===allowedChat;
  const tg = (method, body, timeoutMs) => telegram(token, method, body, timeoutMs);
  const sessions = new Map(); // chatId -> Session
  const firstNames = new Map(); // chatId -> Telegram first name, for the doctor's post-visit calls
  let offset = 0;
  let running = true;

  async function loop() {
    try {
      const me = await tg('getMe', {});
      console.log(`[telegram] bot @${me.username} polling`);
      await tg('deleteWebhook', { drop_pending_updates: false }).catch(() => {});
    } catch (err) {
      console.error(`[telegram] cannot reach bot API: ${err.message}`);
    }
    while (running) {
      try {
        const updates = await tg('getUpdates', { offset, timeout: POLL_TIMEOUT_S, allowed_updates: ['message', 'callback_query'] }, (POLL_TIMEOUT_S + 10) * 1000);
        for (const u of updates) {
          offset = u.update_id + 1;
          handleUpdate(u).catch((e) => console.error('[telegram] update error', e.message));
        }
      } catch (err) {
        console.error(`[telegram] poll error: ${err.message}`);
        await sleep(3000);
      }
    }
  }

  async function handleUpdate(u) {
    if (u.message && u.message.chat && u.message.chat.type === 'private') {
      const chatId = u.message.chat.id;
      if(!chatAllowed(chatId))return;
      const text = (u.message.text || '').trim();
      const c = u.message.contact;
      if (c && sessions.has(chatId)) {
        // Only accept the patient's own number from the share button.
        if (u.message.from && c.user_id === u.message.from.id) sessions.get(chatId).onPhone(c.phone_number);
        return;
      }
      const m = u.message;
      if (doctorChats().has(String(chatId))) { if (text) await onDoctorText(chatId, text); return; }
      if (text === '/doctor') {
        console.log(`[telegram] doctor access asked by chat ${chatId}; add it to DOCTOR_TELEGRAM_IDS in web/.env`);
        await say(chatId, `To use this chat as the doctor's chat, add ${chatId} to DOCTOR_TELEGRAM_IDS in web/.env and restart the web service.`);
        return;
      }
      if (m.from && m.from.first_name) firstNames.set(chatId, String(m.from.first_name).trim().slice(0, 60));
      if (m.voice || m.audio || m.document || (m.photo && m.photo.length)) { await onMedia(chatId, m); return; }
      if (!text) return;
      await deliverText(chatId, text);
    } else if (u.callback_query) {
      const q = u.callback_query;
      const chatId = q.message && q.message.chat.id;
      if(!chatAllowed(chatId)||q.message?.chat?.type!=='private')return;
      tg('answerCallbackQuery', { callback_query_id: q.id }).catch(() => {});
      const s = sessions.get(chatId);
      if (s) s.onButton(q.data, q.message.message_id);
    }
  }

  const patientIdFor = (chatId) => 'tg-' + crypto.createHash('sha256').update('medimitra:' + chatId).digest('hex').slice(0, 16);
  const say = (chatId, text) => tg('sendMessage', { chat_id: chatId, text }).catch(() => {});

  // ---- Doctor handoff --------------------------------------------------
  // One entry per confirmed intake (encounter), numbered for the doctor's
  // /callback. Saved to HANDOFFS_FILE so a restart keeps the numbers and the
  // pending patient check-ins. Synthetic demo data only.
  const handoffs = new Map(); // intakeId (encounter) -> entry
  try {
    if (fs.existsSync(HANDOFFS_FILE)) for (const e of JSON.parse(fs.readFileSync(HANDOFFS_FILE, 'utf8'))) handoffs.set(e.intakeId, e);
  } catch (e) { console.log('[telegram] could not read handoffs file', e.message); }
  function saveHandoffs() {
    try {
      const keep = [...handoffs.values()].filter((e) => Date.now() - Date.parse(e.confirmedAt) < 14 * 864e5);
      fs.writeFileSync(HANDOFFS_FILE + '.tmp', JSON.stringify(keep), { mode: 0o600 });
      fs.renameSync(HANDOFFS_FILE + '.tmp', HANDOFFS_FILE);
    } catch (e) { console.log('[telegram] could not save handoffs', e.message); }
  }
  const nextNumber = () => 1 + Math.max(0, ...[...handoffs.values()].map((e) => e.n || 0));
  const debriefKey = (e) => e.bookingId || 'visit-' + e.intakeId;
  const secretHeader = () => (process.env.DOCTOR_CALL_SECRET ? { Authorization: 'Bearer ' + process.env.DOCTOR_CALL_SECRET } : {});
  const tellDoctors = (text) => Promise.all([...doctorChats()].map((id) => say(id, text.slice(0, 4000))));
  const who = (e) => `#${e.n} ${e.patientName || 'Patient'}`;

  async function localCall(method, p, body) {
    try {
      const res = await fetch(local + p, { method, headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...secretHeader() },
        body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(15000) });
      return { ok: res.ok, status: res.status, data: await res.json().catch(() => ({})) };
    } catch (_) { return { ok: false, status: 0, data: { error: 'network_error' } }; }
  }

  // The patient confirmed (or corrected) the summary: it is already on the
  // record (doctor page). Now tell the doctor and call them with it, once.
  async function handoff(session, summary, unknowns) {
    const intakeId = session.intakeId.replace(/-r\d+$/, '');
    let e = handoffs.get(intakeId);
    const fresh = !e;
    if (!e) {
      e = { n: nextNumber(), intakeId, patientId: session.patientId, chatId: session.chatId, language: session.language,
        patientName: firstNames.get(session.chatId) || null, confirmedAt: new Date().toISOString() };
      handoffs.set(intakeId, e);
    }
    Object.assign(e, { summary, unknowns: unknowns || [] });
    saveHandoffs();
    if (!fresh) return e;
    const r = await localCall('POST', '/voice/handoffs', { intakeId, patientId: e.patientId, summary: summary.slice(0, 1000),
      unknowns: (unknowns || []).filter((u) => typeof u === 'string' && u.trim()).slice(0, 10), language: e.language,
      ...(e.patientName ? { patientName: e.patientName } : {}) });
    e.briefing = r.ok ? r.data.status : 'failed';
    saveHandoffs();
    console.log(`[telegram] handoff ${who(e)} intakeId=${intakeId} briefing=${e.briefing}${r.ok ? '' : ' ' + (r.data.error || r.status)}`);
    const call = r.ok ? (r.data.status === 'simulated' ? '📞 Simulated briefing call (demo mode, no phone rings).' : r.data.status === 'skipped' ? '' : '📞 Calling you now with this brief.')
      : `⚠️ The briefing call didn't start (${r.data.error || 'voice unavailable'}).`;
    await tellDoctors(`🆕 New patient summary ${who(e)} (${LANG_NAME[e.language] || e.language})\n\n📝 ${summary}` +
      (e.unknowns.length ? `\n\nStill unknown: ${e.unknowns.join(', ')}` : '') + `\n\n${call}\nAfter the visit, send /callback ${e.n} and I'll call you to record your notes.`);
    watchDoctorQuestions(session, 'intake-' + intakeId);
    watchDebrief(session.chatId, 'visit-' + intakeId, { intakeId });
    return e;
  }

  function findHandoff(ref) {
    const r = String(ref || '').trim().replace(/^#/, '');
    const all = [...handoffs.values()].sort((a, b) => b.n - a.n);
    if (!r) return all[0] || null;
    return all.find((e) => String(e.n) === r || e.intakeId === r || e.bookingId === r || e.patientId === r) || null;
  }

  async function onDoctorText(chatId, text) {
    const [cmd, ...rest] = text.split(/\s+/);
    const arg = rest.join(' ');
    if (cmd === '/patients' || cmd === '/start' || cmd === '/help') {
      const list = [...handoffs.values()].sort((a, b) => b.n - a.n).slice(0, 10).map((e) =>
        `${who(e)} · ${when(e.confirmedAt)} · ${e.bookingId ? `booked ${e.doctor || ''} ${e.startsAt ? when(e.startsAt) : ''}`.trim() : 'not booked'}\n   ${String(e.summary).slice(0, 120)}` +
        (e.visitNotes ? '\n   ✅ visit notes saved' : ''));
      return say(chatId, `🩺 MediMitra doctor chat\n\n${list.length ? list.join('\n\n') : 'No confirmed patient summaries yet.'}\n\nCommands:\n/callback N  call me to record visit notes for patient N\n/patients  this list`);
    }
    if (cmd === '/callback') {
      const e = findHandoff(arg);
      if (!e) return say(chatId, arg ? `I couldn't find patient "${arg}". Send /patients for the list.` : 'No patients yet. Send /patients for the list.');
      const key = debriefKey(e);
      const r = await localCall('POST', '/voice/debriefs', {
        bookingId: key, intakeId: e.bookingIntakeId || e.intakeId, patientId: e.patientId,
        ...(e.patientName ? { patientName: e.patientName } : {}), ...(e.doctor ? { doctor: e.doctor } : {}), ...(e.startsAt ? { startsAt: e.startsAt } : {}),
        language: LANG_NAME[e.language] ? e.language : 'en', concern: String(e.summary).slice(0, 1000),
        brief: `Visit notes for ${e.patientName || 'the patient'}. Their confirmed summary: ${e.summary}`.slice(0, 1000),
      });
      console.log(`[telegram] doctor /callback ${who(e)} key=${key} -> ${r.status} ${r.data.status || r.data.error || ''}`);
      if (!r.ok) return say(chatId, `⚠️ I couldn't start the visit-notes call for ${who(e)} (${r.data.error || 'voice unavailable'}).`);
      watchVisitNotes(chatId, e, key);
      return say(chatId, r.data.status === 'simulated'
        ? `📞 Simulated visit-notes call for ${who(e)} (demo mode, no phone rings). I'll send you what was saved.`
        : `📞 Calling you now for ${who(e)}. Tell the assistant the diagnosis, medicines (dose, how often, how many days) and when to follow up. I'll send you what was saved and pass it to the patient.`);
    }
    return say(chatId, 'Send /patients for the list, or /callback N after a visit.');
  }

  // Tell the doctor what the visit-notes call saved (the patient side is
  // handled by watchDebrief).
  function watchVisitNotes(chatId, e, key) {
    const until = Date.now() + 30 * 60e3;
    const tick = async () => {
      if (Date.now() > until) return;
      const r = await localCall('GET', `/voice/debriefs/${encodeURIComponent(key)}`);
      const d = r.ok ? r.data : null;
      if (d && d.status === 'complete') {
        e.visitNotes = true; saveHandoffs();
        const next = d.followup?.status === 'scheduled' ? `\n\n🔁 Check-in with the patient on ${fmtIST(d.followup.dueAt)} (${process.env.FOLLOWUPS_ENABLED === '1' ? 'call and Telegram' : 'Telegram'}).` : '\n\nNo follow-up date was given.';
        return say(chatId, `✅ Visit notes saved for ${who(e)} and sent to the patient:\n\n${d.instructions}${next}`);
      }
      if (d && ['failed', 'needs_review'].includes(d.status)) return say(chatId, `⚠️ Visit notes for ${who(e)} were not saved (${String(d.error || d.status).replace(/_/g, ' ')}). Nothing was sent to the patient. Send /callback ${e.n} to try again.`);
      setTimeout(tick, 10e3).unref();
    };
    setTimeout(tick, 5e3).unref();
  }

  // N days after the visit (FOLLOWUP_DAY_MINUTES shortens a day for demos):
  // a text check-in here, alongside the voice follow-up call.
  function scheduleCheckIn(e) {
    if (!e || !e.checkIn || e.checkIn.sent || e.checkIn.armed) return;
    e.checkIn.armed = true;
    const fire = () => {
      const cur = sessions.get(e.chatId);
      // Don't interrupt a conversation in progress; an abandoned one is fair game.
      if (cur && !cur.stopped && !cur.finished && cur.waiter && Date.now() - (cur.lastSentAt || 0) < CHECKIN_IDLE_MS) { setTimeout(fire, 30e3); return; }
      e.checkIn.sent = true; saveHandoffs();
      if (cur && !cur.finished) cur.stop();
      const s2 = new Session(e.chatId);
      s2.intakeId = e.intakeId; s2.patientId = e.patientId; s2.language = e.language;
      sessions.set(e.chatId, s2);
      s2.checkIn(e).catch((err) => { if (!(err instanceof Stopped)) console.error('[telegram] check-in error', err.message); })
        .finally(() => { if (sessions.get(e.chatId) === s2) s2.finished = true; });
    };
    setTimeout(fire, Math.max(0, Date.parse(e.checkIn.dueAt) - Date.now()));
  }
  for (const e of handoffs.values()) {
    if (e.checkIn && !e.checkIn.sent) { delete e.checkIn.armed; scheduleCheckIn(e); }
    else if (!e.checkIn && Date.now() - Date.parse(e.confirmedAt) < 2 * 864e5) setTimeout(() => watchDebrief(e.chatId, debriefKey(e), { intakeId: e.intakeId, doctor: e.doctor, startsAt: e.startsAt }), 0);
  }

  // Typed text, or a transcribed voice note. Starts a session when none is running;
  // a first message then answers the greeting's question.
  async function deliverText(chatId, text, fromVoice) {
    const cur = sessions.get(chatId);
    if (text === '/start' || text === '/restart' || text === '/new') { startSession(chatId); return; }
    if (text === '/record') { await showRecord(chatId); return; }
    if (text === '/memory' || text.startsWith('/memory ')) { await showMemory(chatId,text.slice('/memory'.length).trim()); return; }
    if (!cur || cur.finished) {
      const s = startSession(chatId);
      if (!fromVoice) return; // greeting asks for the concern
      for (let i = 0; i < 50 && !s.waiter; i++) await sleep(100);
      s.onText(text);
      return;
    }
    cur.onText(text);
  }

  async function download(fileId, maxBytes) {
    const f = await tg('getFile', { file_id: fileId });
    if (!f.file_path || (f.file_size && f.file_size > maxBytes)) throw new Error('too_large');
    const res = await fetch(`${API_BASE}/file/bot${token}/${f.file_path}`, { signal: AbortSignal.timeout(30000) });
    if (!res.ok) throw new Error('download_' + res.status);
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > maxBytes) throw new Error('too_large');
    return buf;
  }

  // Voice notes become patient text; photos and PDFs go on the patient's record.
  async function onMedia(chatId, m) {
    const patientId = patientIdFor(chatId);
    const s = sessions.get(chatId);
    tg('sendChatAction', { chat_id: chatId, action: 'typing' }).catch(() => {});
    if (m.voice || m.audio) {
      const f = m.voice || m.audio;
      if ((f.duration || 0) > 60) return say(chatId, 'Please keep voice notes under a minute, or type your message.');
      if (!process.env.SARVAM_API_KEY) return say(chatId, 'Voice notes aren\'t available right now. Please type your message.');
      let heard;
      try { heard = await media.transcribe(await download(f.file_id, 5 * 1024 * 1024), f.mime_type); } catch (e) {
        console.log(`[telegram] voice note failed (${e.message})`);
        return say(chatId, 'I couldn\'t process that voice note. Please try again or type your message.');
      }
      if (!heard.text) return say(chatId, 'I couldn\'t make out that voice note. Please try again or type your message.');
      await say(chatId, `🎤 I heard: "${heard.text}"`);
      return deliverText(chatId, heard.text, true);
    }
    const doc = m.document;
    const f = doc || m.photo[m.photo.length - 1];
    const mime = doc ? doc.mime_type || '' : 'image/jpeg';
    if (!media.FILE_TYPES.test(mime)) return say(chatId, 'I can save photos and PDF files. Please send it as one of those.');
    if (f.file_size && f.file_size > media.MAX_FILE_BYTES) return say(chatId, 'That file is too large. Please send one under 10 MB.');
    let stored;
    try {
      stored = media.storeFile(patientId, doc ? doc.file_name : 'photo.jpg', await download(f.file_id, media.MAX_FILE_BYTES));
    } catch (e) {
      console.log(`[telegram] file save failed (${e.message})`);
      return say(chatId, 'I couldn\'t save that file. Please try again.');
    }
    const caption = String(m.caption || '').trim().slice(0, 300);
    const what = doc ? `a ${mime === 'application/pdf' ? 'PDF' : 'image'} file "${media.safeName(doc.file_name)}"` : 'a photo';
    const note = `Patient shared ${what} (${Math.ceil(stored.bytes / 1024)} KB) in Telegram${caption ? `, with the note: "${caption}"` : ''}. Stored at the clinic as ${stored.name}.`;
    const saved = await media.saveNote(patientId, s && !s.finished ? s.intakeId : null, note, 'file-' + f.file_unique_id);
    if (s && !s.finished) s.transcript.push({ role: 'patient', text: `[Shared ${what}${caption ? `: ${caption}` : ''}]` });
    console.log(`[telegram] stored file for ${patientId} (${stored.bytes} bytes, memory=${saved})`);
    await say(chatId, `📎 Saved to your record for the doctor${saved ? '' : ' (the clinic will see it on this computer)'}.${s && !s.finished && s.waiter ? ' Carry on with the question above.' : ' Send /start to tell me what\'s wrong.'}`);
  }

  const when = (iso) => new Date(iso).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' });

  async function showMemory(chatId,query) {
    try {
      const {memoryClient}=await import('../memory/client.js');
      const memory=memoryClient({url:process.env.MEMORY_URL,token:process.env.TELEGRAM_MEMORY_TOKEN||process.env.MEMORY_TOKEN,patientId:patientIdFor(chatId)});
      const data=query?await memory.search(query):await memory.context();
      const entries=data.entries.slice(0,15);
      const result=entries.map(e=>`Recorded ${e.recordedOn||patientDate(e.createdAt)}${e.effectiveOn?' · Effective '+e.effectiveOn:''} · ${e.kind==='doctor_note'?'Clinician note':'Patient report'}${e.superseded?' (corrected, historical)':''}: ${e.text}`).join('\n\n');
      const guidance=data.assessment==='clarification_needed'&&entries.length?'\n\nSeveral reports match. Try /memory followed by a specific topic.'
        :data.assessment==='partial_match'&&entries.length?'\n\nOnly partial matches found. Try a more specific topic.':'';
      await say(chatId,(result+guidance).slice(0,4000)||'No matching memories.');
    }catch{await say(chatId,'Memory is unavailable. Try again later.');}
  }

  // The same shared record the doctor sees, read back for the patient.
  async function showRecord(chatId) {
    const entries = await media.readRecord(patientIdFor(chatId));
    if (entries === null) return say(chatId, 'Your record isn\'t available right now. Please try again in a moment.');
    if (!entries.length) return say(chatId, 'Your record is empty so far. Send /start to tell me what\'s wrong.');
    const lines = entries.slice(-8).map((e) => `• ${when(e.createdAt)} ${e.kind === 'doctor_note' ? '🩺 Doctor' : e.source === 'voice' ? '📞 Call' : '💬 You'}: ${String(e.text).slice(0, 220)}`);
    return say(chatId, `🗂 Your record (what the clinic sees)

${lines.join('\n\n')}`);
  }

  // Doctor notes and follow-ups (C's clinic workspace) pushed to the patient.
  const watched = new Map(); // chatId -> last seen doctor-note time
  // Post-visit instructions are saved as a doctor note too. Whichever path
  // reaches the patient first sends them; the other skips (per chat).
  const sentTexts = new Map(); // chatId -> Set of note texts already sent
  const alreadySent = (chatId, text) => [...(sentTexts.get(chatId) || [])].some((t) => text.includes(t) || t.includes(text));
  const markSent = (chatId, text) => { if (!sentTexts.has(chatId)) sentTexts.set(chatId, new Set()); sentTexts.get(chatId).add(String(text)); };
  async function checkDoctorNotes() {
    for (const [chatId, seen] of watched) {
      const entries = await media.readRecord(patientIdFor(chatId));
      if (!entries) continue;
      const fresh = entries.filter((e) => e.kind === 'doctor_note' && e.createdAt > seen);
      if (!fresh.length) continue;
      watched.set(chatId, fresh[fresh.length - 1].createdAt);
      for (const e of fresh) {
        if (alreadySent(chatId, String(e.text))) continue;
        markSent(chatId, e.text);
        await say(chatId, `🩺 Message from your doctor:

${String(e.text).slice(0, 800)}

Send /record to see your full record.`);
      }
    }
  }
  const watch = async (chatId) => {
    if (watched.has(chatId)) return;
    const entries = await media.readRecord(patientIdFor(chatId));
    const last = (entries || []).filter((e) => e.kind === 'doctor_note').map((e) => e.createdAt).sort().pop() || new Date().toISOString();
    watched.set(chatId, last);
  };
  setInterval(() => checkDoctorNotes().catch((e) => console.log('[telegram] doctor note check failed', e.message)), DOCTOR_NOTE_POLL_MS).unref();

  function startSession(chatId) {
    watch(chatId).catch(() => {});
    const old = sessions.get(chatId);
    if (old) old.stop();
    const s = new Session(chatId);
    sessions.set(chatId, s);
    s.run().catch((e) => {
      if (!(e instanceof Stopped)) {
        console.error('[telegram] session error', e);
        s.send('Something went wrong. Send /start to begin again.').catch(() => {});
      }
    }).finally(() => { if (sessions.get(chatId) === s) s.finished = true; });
    return s;
  }

  class Session {
    constructor(chatId) {
      this.chatId = chatId;
      this.intakeId = 'tg-' + Math.random().toString(36).slice(2, 12);
      // Stable per Telegram chat, without exposing the raw chat id downstream.
      this.patientId = 'tg-' + crypto.createHash('sha256').update('medimitra:' + chatId).digest('hex').slice(0, 16);
      this.concern = '';
      this.details = '';
      this.language = 'en';
      this.turns = [];
      this.transcript = []; // full chat, sent to B so the call continues from here
      this.waiter = null;   // { kind: 'text'|'button', resolve, options, promptId, messageId }
      this.promptSeq = 0;
      this.stopped = false;
      this.recalls = 0;
    }

    stop() {
      this.stopped = true;
      if (this.waiter) this.waiter.reject(new Stopped());
      this.waiter = null;
    }

    check() { if (this.stopped) throw new Stopped(); }

    // Options are a reply keyboard, so a tap is sent as the patient's own
    // message (right-hand side) and matched back to the option by its text.
    async send(text, buttons) {
      this.check();
      const body = { chat_id: this.chatId, text };
      if (buttons && buttons.length) {
        body.reply_markup = {
          keyboard: buttons.map((b) => [{ text: b.text.slice(0, 60) }]),
          one_time_keyboard: true, resize_keyboard: true, is_persistent: false,
        };
        this.kbShown = true;
      } else if (this.kbShown) {
        body.reply_markup = { remove_keyboard: true };
        this.kbShown = false;
      }
      const msg = await tg('sendMessage', body);
      this.lastSentAt = Date.now();
      return msg.message_id;
    }

    async bot(text) {
      this.transcript.push({ role: 'assistant', text });
      return this.send(text);
    }

    typing() { tg('sendChatAction', { chat_id: this.chatId, action: 'typing' }).catch(() => {}); }

    // Wait for typed text; optional quick replies as buttons (either works).
    ask(question, quickReplies) {
      this.check();
      this.transcript.push({ role: 'assistant', text: question });
      return new Promise(async (resolve, reject) => {
        const promptId = String(++this.promptSeq);
        const opts = (quickReplies || []).slice(0, 4);
        const waiter = { kind: 'text', resolve, reject, promptId, options: opts };
        this.waiter = waiter;
        try {
          waiter.messageId = await this.send(question, opts.map((o) => ({ text: o })));
        } catch (e) { reject(e); }
      }).then((a) => { this.transcript.push({ role: 'patient', text: a }); return a; });
    }

    // Buttons only. Resolves with the chosen option's value.
    choose(text, options) {
      this.check();
      this.transcript.push({ role: 'assistant', text });
      return new Promise(async (resolve, reject) => {
        const promptId = String(++this.promptSeq);
        const waiter = { kind: 'button', resolve, reject, promptId, options };
        this.waiter = waiter;
        try {
          waiter.messageId = await this.send(text, options.map((o) => ({ text: o.label })));
        } catch (e) { reject(e); }
      });
    }

    // Phone number: share-contact button or typed. Kept out of the transcript.
    askPhone(question) {
      this.check();
      return new Promise(async (resolve, reject) => {
        const promptId = String(++this.promptSeq);
        this.waiter = { kind: 'phone', resolve, reject, promptId, options: [] };
        try {
          await tg('sendMessage', {
            chat_id: this.chatId, text: question,
            reply_markup: { keyboard: [[{ text: '📱 Share my number', request_contact: true }]], one_time_keyboard: true, resize_keyboard: true },
          });
          this.kbShown = true;
        } catch (e) { reject(e); }
      });
    }

    onPhone(number) {
      const w = this.waiter;
      if (w && w.kind === 'phone') this.settle(w, number);
    }

    onText(text) {
      const w = this.waiter;
      if (!w) return;
      if (w.kind === 'phone') { this.settle(w, text); return; }
      if (w.kind === 'button') {
        const norm = (x) => String(x).trim().slice(0, 60).toLowerCase();
        const opt = w.options.find((o) => norm(o.label) === norm(text));
        if (!opt) {
          this.send('Please tap one of the options below.', w.options.map((o) => ({ text: o.label }))).catch(() => {});
          return;
        }
        this.transcript.push({ role: 'patient', text: opt.label });
        this.settle(w, opt.value);
        return;
      }
      this.settle(w, text);
    }

    onButton(data, messageId) {
      const w = this.waiter;
      const [pid, idx] = String(data || '').split(':');
      if (!w || pid !== w.promptId) return; // stale or double tap
      const opt = w.options[Number(idx)];
      if (opt === undefined) return;
      const label = typeof opt === 'string' ? opt : opt.label;
      this.settle(w, typeof opt === 'string' ? opt : opt.value, messageId);
      if (w.kind === 'button') this.transcript.push({ role: 'patient', text: label });
    }

    settle(w, value) {
      this.waiter = null;
      w.resolve(value);
    }

    async api(method, path, body, extraHeaders) {
      this.check();
      try {
        const res = await fetch(local + path, {
          method,
          headers: body || extraHeaders ? { ...(body ? { 'content-type': 'application/json' } : {}), ...extraHeaders } : undefined,
          body: body ? JSON.stringify(body) : undefined,
        });
        let data = {};
        try { data = await res.json(); } catch (_) { /* empty */ }
        return { ok: res.ok, status: res.status, data };
      } catch (_) {
        return { ok: false, status: 0, data: { error: 'network_error' } };
      }
    }

    async aiCall(path, body) {
      for (let attempt = 0; ; attempt++) {
        this.typing();
        const r = await this.api('POST', path, body);
        if (r.ok) return r.data;
        if (attempt === 0) continue;
        await this.choose('I\'m having trouble thinking of the next step.', [{ label: 'Try again', value: 'retry' }]);
      }
    }

    async redFlagStop(text, force) {
      if (!force && !RED_FLAGS.test(text)) return false;
      // B briefs the doctor (a real call in live mode) with what triggered this.
      // Wait a minute so a patient who taps "Not an emergency" doesn't ring the
      // doctor; with no answer, or "Start over", the brief goes ahead.
      const brief = () => this.api('POST', '/voice/emergencies', {
        intakeId: this.intakeId, patientId: this.patientId, concern: this.concern || 'Not given',
        details: String(this.details || this.answersSoFar() || '').slice(0, 1000),
        trigger: String(text || this.turns.at(-1)?.a || this.concern || '').slice(0, 1000),
        language: this.language,
      }).catch(() => {});
      let briefed = false;
      const sendBrief = () => { if (!briefed) { briefed = true; brief(); } };
      const timer = setTimeout(sendBrief, EMERGENCY_BRIEF_DELAY_MS);
      const r = await this.api('GET', '/voice/emergency');
      const contacts = (r.ok && Array.isArray(r.data.contacts) ? r.data.contacts : null)
        || [{ label: 'Ambulance (108)', tel: '108' }, { label: 'Emergency (112)', tel: '112' }];
      const lines = contacts.slice(0, 4).map((c) => `📞 ${c.label}: ${c.tel}`).join('\n');
      const v = await this.choose(`⚠️ This could be an emergency. Call an ambulance or go to the nearest emergency department now. I have paused booking so you are not delayed.\n\n${lines}\n\nIf this is not an emergency, tap Continue.`, [
        { label: '✅ Not an emergency, continue', value: 'go' },
        { label: '🔁 Start over', value: 'restart' },
      ]);
      if (v === 'go') {
        if (!briefed) { clearTimeout(timer); briefed = true; }
        this.flagClearedAt = this.turns.length;
        this.callFlagCleared = true;
        await this.bot('OK, let\'s carry on.');
        return false;
      }
      clearTimeout(timer); sendBrief();
      setImmediate(() => startSession(this.chatId));
      throw new Stopped();
    }

    // "Call me later": Cal.com callback slot via B; B's agent calls then with this chat's context.
    async scheduleLater() {
      this.typing();
      const r = await this.api('GET', '/voice/scheduled-calls/slots');
      const slots = r.ok && Array.isArray(r.data.slots) ? r.data.slots.slice(0, 6) : [];
      if (!slots.length) {
        const l = await this.api('GET', `/voice/scheduled-calls/link?intakeId=${encodeURIComponent(this.intakeId)}`);
        const why = l.ok && /^https:\/\//.test(l.data.url || '')
          ? `Pick a call time here: ${l.data.url}\n\nOr carry on now:`
          : (r.ok ? 'There are no call times open right now.' : 'Scheduling a call isn\'t available right now.');
        const v = await this.choose(why, [
          { label: '📞 Call me now', value: 'call' },
          { label: '💬 Continue in chat', value: 'chat' },
        ]);
        return { redirect: v };
      }
      const start = await this.choose('When should we call you?', slots.map((iso) => ({ label: fmtIST(iso), value: iso })));
      let phone = null;
      let raw = await this.askPhone('What number should we call? Tap "Share my number", or type it with the country code (for example +91 98xxxxxxxx).');
      while (!(phone = normalisePhone(raw))) {
        raw = await this.askPhone('That doesn\'t look like a phone number. Please try again, for example +91 98xxxxxxxx.');
      }
      await tg('sendMessage', { chat_id: this.chatId, text: 'Thanks.', reply_markup: { remove_keyboard: true } }).catch(() => {});
      this.kbShown = false;

      this.details = await this.draftDetails();
      const intake = await this.api('POST', '/voice/intakes', this.intakeBody(false));
      if (!intake.ok) {
        await this.send('Your chat could not be saved. Please continue in chat and try again.');
        return { redirect: 'chat' };
      }
      for (;;) {
        const b = await this.api('POST', '/voice/scheduled-calls', { intakeId: this.intakeId, start, phone });
        if (b.ok) {
          await this.send(`📅 Call booked for ${fmtIST(b.data.startsAt || start)} to ${b.data.phone || maskPhone(phone)}. Our assistant will call with what you've told me here. I'll send you the call summary and next steps here afterwards.`);
          watchScheduledCall(this, b.data.uid, b.data.startsAt || start);
          break;
        }
        const v = await this.choose(`I couldn't book that call time (${b.data.error || b.status || 'network'}).`, [
          { label: 'Try again', value: 'retry' },
          { label: '💬 Continue in chat', value: 'chat' },
        ]);
        if (v === 'chat') return { redirect: 'chat' };
      }
      await this.send('While you wait for the call, let\'s book you a doctor.');
      if (intake.ok) {
        const done = await this.pollIntake('text');
        if (done.result) return { result: done.result };
      }
      return { result: { summary: this.details || `${this.concern}.`, unknowns: [] } };
    }

    // callSummary: set after a call. It was already screened, so an AI red flag
    // only counts once the patient has said something new here.
    async followUps(stage, max, scripted, callSummary) {
      let asked = 0;
      const lang = stage === 'text' ? this.language : 'en';
      // A dismissed flag only covers what the patient had said then; anything new is screened again.
      const flagged = (d) => d.redFlag && this.turns.length !== this.flagClearedAt && (!callSummary || asked > 0);
      for (let i = 0; i < max; i++) {
        let q;
        if (aiEnabled()) {
          const d = await this.aiCall('/ai/next', { concern: this.concern, turns: this.turns, language: lang, stage, callSummary });
          if (flagged(d) && await this.redFlagStop('', true)) return true;
          if (d.done || !d.question) break;
          q = { q: d.question, chips: d.quickReplies || [] };
        } else {
          const s = scripted[asked];
          if (!s) break;
          q = { q: s, chips: [] };
        }
        const a = await this.ask(q.q, q.chips);
        this.turns.push({ q: q.q, a });
        asked++;
        if (await this.redFlagStop(a)) return true;
      }
      if (aiEnabled() && asked >= max) {
        const d = await this.aiCall('/ai/next', { concern: this.concern, turns: this.turns, language: lang, stage, callSummary });
        if (flagged(d) && await this.redFlagStop('', true)) return true;
      }
      return false;
    }

    answersSoFar() {
      return this.turns.map((t) => t.a.trim().replace(/[.\s]+$/, '')).filter(Boolean).join('. ');
    }

    async draftDetails(callSummary) {
      if (!aiEnabled()) return [callSummary, this.answersSoFar()].filter(Boolean).join(' ');
      const d = await this.aiCall('/ai/summary', { concern: this.concern, turns: this.turns, callSummary });
      return d.summary || [callSummary, this.answersSoFar()].filter(Boolean).join(' ');
    }

    intakeBody(consent) {
      return {
        intakeId: this.intakeId, concern: this.concern, details: this.details, language: this.language, consent,
        channel: 'telegram', patientId: this.patientId, transcript: this.transcript.slice(-24).map((m) => ({ role: m.role, text: String(m.text).slice(0, 200) })),
      };
    }

    async pollIntake(mode) {
      const deadline = Date.now() + (POLL_LIMIT_MS[mode] || POLL_LIMIT_MS.mock);
      let toldEnded = false;
      while (Date.now() < deadline) {
        await sleep(POLL_MS);
        this.check();
        const r = await this.api('GET', `/voice/intakes/${encodeURIComponent(this.intakeId)}`);
        if (r.ok && r.data.callEnded && !toldEnded) { toldEnded = true; await this.send('✅ Call ended. Preparing your summary, this takes a few seconds…'); }
        if (r.ok && r.data.status === 'complete') return { result: { summary: r.data.summary || '', unknowns: r.data.unknowns || [], booking: r.data.booking || null, possibleEmergency: Boolean(r.data.possibleEmergency) } };
        if (r.ok && r.data.status === 'failed') return { why: `The call didn't complete${r.data.error ? ` (${r.data.error})` : ''}.` };
        if (!r.ok && r.status !== 0 && r.status !== 503) return { why: `Couldn't check the call (${r.data.error || r.status}).` };
      }
      return { why: 'The call is taking longer than expected.' };
    }

    async callIntake() {
      for (;;) {
        const start = await this.api('POST', '/voice/intakes', this.intakeBody(true));
        let outcome;
        if (!start.ok) {
          outcome = { why: start.status === 503 || start.status === 0 ? 'The calling service is not reachable right now.' : `The call could not start (${start.data.error || start.status}).` };
        } else {
          const mode = start.data.mode || 'mock';
          await this.send(mode === 'live' ? '📞 Calling your registered number now. Please pick up.' : '📞 Starting a simulated call (demo mode)…');
          outcome = await this.pollIntake(mode);
        }
        if (outcome.result) return outcome.result;
        const next = await this.choose(outcome.why, [
          { label: 'Try again', value: 'retry' },
          { label: 'Continue in chat', value: 'chat' },
        ]);
        if (next === 'chat') return null;
      }
    }

    async textIntake() {
      await this.bot('No problem, let\'s continue here.');
      if (await this.followUps('text', 3, [
        'Where exactly is it (which side or spot), and is it getting better or worse?',
        'Are you taking any medicines, or have you had problems there before? Say "none" if not.',
      ])) throw new Stopped();
      this.details = await this.draftDetails();
      for (;;) {
        const start = await this.api('POST', '/voice/intakes', this.intakeBody(false));
        const outcome = start.ok ? await this.pollIntake('text') : { why: 'I couldn\'t reach the intake service.' };
        if (outcome.result) return outcome.result;
        const next = await this.choose(outcome.why, [
          { label: 'Try again', value: 'retry' },
          { label: 'Use my own words', value: 'own' },
        ]);
        if (next === 'own') return { summary: `${this.concern}. ${this.details}.`.replace(/\.\./g, '.'), unknowns: [] };
      }
    }

    async review(result) {
      let summary = result.summary;
      let unknowns = result.unknowns || [];
      for (;;) {
        const text = `Here's what I'll share with the doctor:\n\n📝 ${summary}` + (unknowns.length ? `\n\nStill unknown: ${unknowns.join(', ')}` : '') + '\n\nIs this right?';
        const v = await this.choose(text, [
          { label: '✅ Looks right, find a doctor', value: 'ok' },
          { label: '✏️ Fix something', value: 'edit' },
        ]);
        if (v === 'ok') { this.confirmedUnknowns = unknowns; return { summary, unknowns }; }
        const fixed = await this.ask('Send the corrected summary in one message (for example change left to right).');
        await this.redFlagStop(fixed); // typed by the patient, so screen it
        if (fixed.trim()) summary = fixed.trim();
      }
    }

    // The summary the patient confirmed or corrected, on the shared record under this patient.
    async saveConfirmed(summary) {
      if (!summary || summary === this.savedSummary) return;
      this.savedSummary = summary;
      await media.saveNote(this.patientId, this.intakeId.replace(/-r\d+$/, ''), `Patient-confirmed summary: ${summary}`, `confirmed-${this.intakeId}-${summary}`);
      await handoff(this, summary, this.confirmedUnknowns).catch((e) => console.error('[telegram] handoff failed', e.message));
    }

    // Text check-in after the visit. Saved on the same encounter for the doctor.
    async checkIn(e) {
      const doc = e.doctor || 'your doctor';
      const feel = await this.choose(`👋 Hi${e.patientName ? ' ' + e.patientName : ''}, it's MediMitra checking in after your visit with ${doc}. How are you feeling now?`, [
        { label: '😊 Better', value: 'better' },
        { label: '😐 About the same', value: 'same' },
        { label: '😟 Worse', value: 'worse' },
      ]);
      let what = '';
      if (feel === 'worse') {
        what = (await this.ask('Sorry to hear that. What has got worse?')).trim();
        if (await this.redFlagStop(what)) return;
      }
      const extra = (await this.ask(`Anything you'd like ${doc} to know, like side effects or questions about your medicines?`, ['Nothing else'])).trim();
      if (extra && extra !== 'Nothing else' && await this.redFlagStop(extra)) return;
      const label = { better: 'better', same: 'about the same', worse: 'worse' }[feel];
      const note = [`Telegram check-in after the visit: patient feels ${label}.`, what && `What got worse: ${what}.`,
        extra && extra !== 'Nothing else' && `Patient adds: ${extra}`, feel === 'worse' && 'CLINICIAN REVIEW NEEDED.'].filter(Boolean).join(' ');
      const saved = await media.saveNote(this.patientId, e.intakeId, note, `checkin-${e.intakeId}`);
      e.checkIn.result = label; saveHandoffs();
      console.log(`[telegram] check-in ${who(e)} feels=${label} saved=${saved}`);
      await tellDoctors(`${feel === 'worse' ? '⚠️' : '🔁'} Check-in from ${who(e)}: ${note}`);
      await this.send(feel === 'worse'
        ? `Thanks. I've passed this to ${doc} for review. If anything feels severe or sudden, call 108 or 112 or go to the nearest emergency department now.`
        : `Thanks, I've passed this to ${doc}. Send /start any time if something changes.`);
    }

    // C's doctor matching (mock directory) through B's tool bridge. Suggestion only.
    async suggestDoctor(summary) {
      const secret = process.env.VOICE_TOOLS_SECRET;
      if (!secret) return;
      const r = await this.api('POST', '/voice/tools/match-doctors',
        { concern: `${this.concern}. ${summary}`.slice(0, 1000), language: ['en', 'kn', 'hi'].includes(this.language) ? this.language : 'en' },
        { authorization: 'Bearer ' + secret });
      if (!r.ok || r.data.status !== 'matched' || !Array.isArray(r.data.doctors) || !r.data.doctors.length) return;
      const lines = r.data.doctors.slice(0, 3).map((d, i) => `${i ? '•' : '⭐'} ${d.name}, ${d.specialty}, ₹${d.feeInr}, speaks ${(d.languages || []).map((l) => LANG_NAME[l] || l).join('/')}${(d.modes || []).includes('video') ? ', video ok' : ''}`);
      await this.send(`🩺 Best match for what you described:

${lines.join('\n')}

These are from the clinic directory. Pick any open time below.`);
    }

    async book(confirmed) {
      await this.saveConfirmed(confirmed.summary);
      await this.suggestDoctor(confirmed.summary).catch(() => {});
      let anyLanguage = false;
      for (;;) {
        const q = anyLanguage ? '' : `?language=${encodeURIComponent(this.language)}`;
        const r = await this.api('GET', `/clinic/slots${q}`);
        if (!r.ok) {
          await this.choose('I couldn\'t load appointment times.', [{ label: 'Try again', value: 'retry' }]);
          continue;
        }
        const slots = r.data.slots || [];
        if (!slots.length) {
          const opts = [{ label: 'Refresh', value: 'refresh' }];
          if (!anyLanguage) opts.push({ label: 'Show any language', value: 'any' });
          const v = await this.choose(anyLanguage ? 'There are no open times right now.' : `No open times with a ${LANG_NAME[this.language] || this.language}-speaking doctor right now.`, opts);
          if (v === 'any') anyLanguage = true;
          continue;
        }
        const slot = await this.choose('These doctors are available. Pick a time:', slots.slice(0, 8).map((s) => ({
          label: `${s.doctor} · ${fmtIST(s.startsAt)} · ${LANG_NAME[s.language] || s.language}`, value: s,
        })));
        const body = {
          intakeId: this.intakeId, slotId: slot.slotId, language: slot.language || this.language,
          patientId: this.patientId, ...(firstNames.get(this.chatId) ? { patientName: firstNames.get(this.chatId) } : {}),
          summary: confirmed.summary, unknowns: confirmed.unknowns,
        };
        for (;;) {
          const b = await this.api('POST', '/clinic/bookings', body);
          if (b.status === 409) { await this.send('Sorry, someone just took that time. Here are the latest times.'); break; }
          if (b.ok && b.data.status === 'confirmed') {
            await this.send(`✅ Appointment confirmed\n\nDoctor: ${slot.doctor}\nWhen: ${fmtIST(slot.startsAt)}\nLanguage: ${LANG_NAME[slot.language] || slot.language}\nBooking: ${b.data.bookingId}\n\n${slot.doctor} will get your summary before the visit, so you won't need to repeat yourself. Send /start for a new request.`);
            console.log(`[telegram] booked ${b.data.bookingId} intakeId=${this.intakeId}`);
            const h = handoffs.get(this.intakeId.replace(/-r\d+$/, ''));
            if (h) {
              Object.assign(h, { bookingId: b.data.bookingId, bookingIntakeId: this.intakeId, doctor: slot.doctor, startsAt: slot.startsAt });
              saveHandoffs();
              tellDoctors(`📅 ${who(h)} booked ${slot.doctor} for ${fmtIST(slot.startsAt)}. You'll get the usual brief 10 minutes before. After the visit, send /callback ${h.n}.`).catch(() => {});
            }
            watchDoctorQuestions(this, b.data.bookingId, { doctor: slot.doctor, startsAt: slot.startsAt });
            watchDebrief(this.chatId, b.data.bookingId, { doctor: slot.doctor, startsAt: slot.startsAt });
            return;
          }
          const v = await this.choose(`The booking didn't go through (${b.data.error || b.status || 'network'}).`, [
            { label: 'Try again', value: 'retry' },
            { label: 'Pick another time', value: 'other' },
          ]);
          if (v === 'other') break;
        }
      }
    }

    async run() {
      console.log(`[telegram] new session intakeId=${this.intakeId}`);
      this.concern = await this.ask('Hi, I\'m MediMitra, the clinic\'s assistant. I can\'t diagnose, but I can get you to the right doctor quickly.\n\nWhat\'s changed with your health?');
      if (await this.redFlagStop(this.concern)) return;
      if (await this.followUps('first', 4, ['When did it start, and what is it stopping you from doing?'])) return;
      this.details = this.answersSoFar();

      this.language = await this.choose('Which language would you like to speak in?', LANGS.map((l) => ({ label: l.label, value: l.code })));
      let how = await this.choose('Thanks. A short call is the quickest way to get the details right. Shall I call you now, pick a time for a call, or would you rather continue here?', [
        { label: '📞 Call me now', value: 'call' },
        { label: '📅 Call me later', value: 'later' },
        { label: '💬 Continue in chat', value: 'chat' },
      ]);
      let result = null;
      if (how === 'later') {
        const r = await this.scheduleLater();
        if (r.result) result = r.result;
        else how = r.redirect;
      }
      let confirmed = null;
      if (how === 'call') {
        this.details = await this.draftDetails();
        result = await this.callIntake();
        if (result) {
          // The doctor is briefed once the patient confirms the summary
          // (handoff), which also watches for the doctor's questions.
          const next = await this.afterCall(result);
          if (!next) return; // emergency stop, booked during the call, or done
          confirmed = next;
        }
      }
      if (!confirmed) {
        if (!result) result = await this.textIntake();
        if (result.possibleEmergency && await this.redFlagStop('', true)) return;
        confirmed = await this.review(result);
      }
      await this.book(confirmed);
    }

    // Questions the doctor asked on the briefing call that the summary did not
    // answer. Each answer goes back to B as soon as it is given, so a /start
    // part-way through keeps what was already answered.
    async answerDoctorQuestions(bookingId, doctor, questions) {
      const who = doctor || 'Your doctor';
      const about = bookingId.startsWith('intake-') ? 'about your call summary' : `before your visit (booking ${bookingId})`;
      await this.send(`🩺 ${who} has ${questions.length === 1 ? 'a question' : `${questions.length} questions`} ${about}.\n\nYour answers go straight to ${who}, so the visit can focus on you. Reply to each in a message, or tap a button if you're not sure.`);
      let unsent = 0;
      for (const [i, question] of questions.entries()) {
        const head = questions.length > 1 ? `Question ${i + 1} of ${questions.length}\n\n` : '';
        const answer = (await this.ask(head + question, ["I don't know", 'Skip'])).trim();
        if (!answer || answer === 'Skip') continue;
        if (await this.redFlagStop(answer)) return;
        let sent = false;
        for (let attempt = 0; attempt < 2 && !sent; attempt++) {
          const r = await this.api('POST', `/voice/briefings/${encodeURIComponent(bookingId)}/answers`, { answers: [{ question, answer: answer.slice(0, 1000) }] });
          sent = r.ok;
        }
        if (!sent) unsent++;
      }
      console.log(`[telegram] doctor questions answered booking=${bookingId} unsent=${unsent}`);
      await this.send(unsent
        ? `Thanks. I couldn't send ${unsent === 1 ? 'one answer' : `${unsent} answers`} to ${who}, so please mention ${unsent === 1 ? 'it' : 'them'} when you speak to ${who}. Send /start for a new request.`
        : `✅ Thanks. ${who} will see your answers on your record. Send /start for a new request.`);
    }

    // After a call: share the call summary and offer next steps.
    // Returns {summary, unknowns} to go on to booking, or null when finished.
    async afterCall(result) {
      let r = result;
      for (;;) {
        if (r.possibleEmergency && !this.callFlagCleared && await this.redFlagStop('', true)) return null;
        if (r.booking && r.booking.bookingId) {
          const b = r.booking;
          await this.send(`📞 Call summary\n\n📝 ${r.summary}\n\n✅ Booked during the call\nDoctor: ${b.doctor || 'Your doctor'}${b.startsAt ? `\nWhen: ${fmtIST(b.startsAt)}` : ''}\nBooking: ${b.bookingId}\n\nSend /start for a new request.`);
          watchDoctorQuestions(this, b.bookingId, { doctor: b.doctor, startsAt: b.startsAt });
          watchDebrief(this.chatId, b.bookingId, { doctor: b.doctor, startsAt: b.startsAt });
          return null;
        }
        const unknown = (r.unknowns || []).length ? `\n\nStill unknown: ${r.unknowns.join(', ')}` : '';
        const v = await this.choose(`📞 Call summary\n\n📝 ${r.summary}${unknown}\n\nWhat would you like to do next?`, [
          { label: '📅 Book an appointment', value: 'book' },
          { label: '✏️ Fix the summary', value: 'fix' },
          { label: '💬 Add more details', value: 'more' },
          { label: '📞 Call me again', value: 'again' },
          { label: '🚑 I need emergency help', value: 'emergency' },
          { label: '👋 That\'s all for now', value: 'done' },
        ]);
        if (v === 'book') { this.confirmedUnknowns = r.unknowns || []; return { summary: r.summary, unknowns: r.unknowns || [] }; }
        if (v === 'emergency') { if (await this.redFlagStop('', true)) return null; }
        if (v === 'done') { this.confirmedUnknowns = r.unknowns || []; await this.saveConfirmed(r.summary); await this.send('Thanks. Your summary is saved for the clinic. Send /start whenever you want to book.'); return null; }
        if (v === 'fix') {
          const fixed = await this.ask('Send the corrected summary in one message (for example change left to right).');
          await this.redFlagStop(fixed); // typed by the patient, so screen it
          if (fixed.trim()) r = { ...r, summary: fixed.trim() };
        } else if (v === 'more') {
          const before = this.turns.length;
          if (await this.followUps('text', 2, ['What else should the doctor know?'], r.summary)) return null;
          if (this.turns.length > before) r = { ...r, summary: await this.draftDetails(r.summary) };
        } else if (v === 'again') {
          this.intakeId = this.intakeId.replace(/-r\d+$/, '') + '-r' + (++this.recalls);
          this.details = r.summary;
          const again = await this.callIntake();
          if (again) r = again;
        }
      }
    }
  }

  // After a booking, B briefs the doctor (ten minutes before the visit, or when
  // the doctor asks for it). Questions the brief could not answer come back on
  // GET /voice/briefings/:bookingId; ask the patient here once they are free.
  // In memory only: a restart stops watching.
  function watchDoctorQuestions(session, bookingId, { doctor, startsAt } = {}) {
    if (!bookingId) return;
    const chatId = session.chatId;
    const visit = Date.parse(startsAt);
    const until = (Number.isFinite(visit) ? visit : Date.now() + 3 * 864e5) + 2 * 3600e3;
    let questions = null;
    const tick = async () => {
      if (Date.now() > until) return;
      try {
        if (!questions) {
          const res = await fetch(`${local}/voice/briefings/${encodeURIComponent(bookingId)}`);
          const data = res.ok ? await res.json() : null;
          if (data && data.status === 'failed') return;
          if (data && data.status === 'complete') {
            questions = (data.questions || []).filter((q) => !(data.answers || []).some((a) => a.question === q));
            if (!questions.length) return;
            console.log(`[telegram] doctor asked ${questions.length} question(s) booking=${bookingId}`);
          }
        }
        if (questions) {
          const cur = sessions.get(chatId);
          // Don't interrupt a conversation in progress; try again shortly.
          if (!cur || cur.stopped || !cur.waiter) {
            const s2 = new Session(chatId);
            s2.intakeId = session.intakeId; s2.patientId = session.patientId; s2.language = session.language;
            sessions.set(chatId, s2);
            s2.answerDoctorQuestions(bookingId, doctor, questions)
              .catch((e) => { if (!(e instanceof Stopped)) console.error('[telegram] doctor questions error', e.message); })
              .finally(() => { if (sessions.get(chatId) === s2) s2.finished = true; });
            return;
          }
        }
      } catch (_) { /* voice briefly down; try again */ }
      setTimeout(tick, questions ? 20e3 : 60e3).unref();
    };
    setTimeout(tick, 5e3).unref();
  }

  // After the visit, B calls the doctor for a debrief (DEBRIEF_AFTER_MINUTES
  // after the start, or from the dashboard). Once the doctor has confirmed the
  // read-back, send the patient the same written instructions the follow-up
  // call will go over. Unconfirmed or failed debriefs are never sent.
  function watchDebrief(chatId, bookingId, { doctor, startsAt, intakeId } = {}) {
    if (!bookingId) return;
    const visit = Date.parse(startsAt);
    const from = Number.isFinite(visit) ? visit : Date.now();
    const until = from + 2 * 864e5;
    const tick = async () => {
      if (Date.now() > until) return;
      try {
        const secret = process.env.DOCTOR_CALL_SECRET;
        const res = await fetch(`${local}/voice/debriefs/${encodeURIComponent(bookingId)}`, {
          headers: secret ? { Authorization: 'Bearer ' + secret } : {}, redirect: 'error', signal: AbortSignal.timeout(14000),
        });
        const data = res.ok ? await res.json() : null;
        if (data && ['failed', 'needs_review'].includes(data.status)) return;
        if (data && data.status === 'complete' && data.instructions) {
          const who = doctor || data.doctor || 'Your doctor';
          const h = intakeId ? handoffs.get(intakeId) : [...handoffs.values()].find((e) => e.bookingId === bookingId);
          const scheduled = data.followup?.status === 'scheduled';
          if (h && scheduled && !h.checkIn) { h.checkIn = { dueAt: data.followup.dueAt }; h.visitNotes = true; saveHandoffs(); scheduleCheckIn(h); }
          const next = scheduled
            ? `\n\n${process.env.FOLLOWUPS_ENABLED === '1' ? '📞 We\'ll call you' : '💬 We\'ll check in here'} on ${fmtIST(data.followup.dueAt)} to see how you're doing.` : '';
          if (alreadySent(chatId, data.instructions)) {
            if (next) await tg('sendMessage', { chat_id: chatId, text: `${next.trim()} We'll go over ${who}'s instructions above.` });
          } else {
            markSent(chatId, data.instructions);
            await tg('sendMessage', { chat_id: chatId, text: `📋 ${who}'s instructions from your visit (confirmed by ${who}):\n\n${data.instructions}${next}\n\nIf anything gets worse or you notice a warning sign, call 108 or 112 or go to the nearest emergency department.` });
          }
          console.log(`[telegram] sent post-visit instructions booking=${bookingId}`);
          return;
        }
      } catch (_) { /* voice briefly down; try again */ }
      setTimeout(tick, 60e3).unref();
    };
    // A clinician can mark a visit finished early from the CLI or dashboard.
    setTimeout(tick, 5e3).unref();
  }

  // After a scheduled callback, B reports the result on GET /voice/scheduled-calls
  // (state "completed" with summary/unknowns/possibleEmergency). Watch from the
  // slot start for up to 45 minutes, then share the summary and next steps.
  function watchScheduledCall(session, uid, startsAt) {
    if (!uid) return;
    const chatId = session.chatId;
    const until = Date.parse(startsAt) + 45 * 60e3;
    let toldEnded = false;
    const tick = async () => {
      if (Date.now() > until) return;
      try {
        const res = await fetch(`${local}/voice/scheduled-calls`);
        const data = await res.json();
        const call = (data.calls || []).find((c) => c.uid === uid);
        if (call && ['failed', 'cancelled'].includes(call.state)) {
          await tg('sendMessage', { chat_id: chatId, text: `Your scheduled call didn't go through${call.error ? ` (${call.error})` : ''}. Send /start to try again.` });
          return;
        }
        if (call && call.callEnded && !toldEnded) {
          toldEnded = true;
          await tg('sendMessage', { chat_id: chatId, text: '✅ Call ended. Preparing your summary, this takes a few seconds…' });
        }
        if (call && call.state === 'completed' && call.summary) {
          const cur = sessions.get(chatId);
          if (cur && cur.waiter && !cur.stopped) {
            await tg('sendMessage', { chat_id: chatId, text: `📞 Your scheduled call finished.\n\n📝 ${call.summary}\n\nSend /start after this to act on it.` });
            return;
          }
          // Start a fresh session from the call result so the patient gets next steps.
          const s2 = new Session(chatId);
          s2.intakeId = session.intakeId; s2.patientId = session.patientId;
          s2.concern = session.concern; s2.language = session.language; s2.turns = session.turns.slice();
          sessions.set(chatId, s2);
          s2.afterCall({ summary: call.summary, unknowns: call.unknowns || [], possibleEmergency: Boolean(call.possibleEmergency), booking: call.booking || null })
            .then((next) => next && s2.book(next))
            .catch((e) => { if (!(e instanceof Stopped)) console.error('[telegram] post-call error', e.message); });
          return;
        }
      } catch (_) { /* voice briefly down; try again */ }
      setTimeout(tick, SCHEDULED_POLL_MS).unref();
    };
    setTimeout(tick, Math.max(0, Date.parse(startsAt) - Date.now())).unref();
  }

  loop();
  return { stop: () => { running = false; } };
}

async function telegram(token, method, body, timeoutMs = 15000) {
  const res = await fetch(`${API_BASE}/bot${token}/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const data = await res.json().catch(() => ({}));
  if (!data.ok) throw new Error(`${method} failed: ${data.description || res.status}`);
  return data.result;
}

function fmtIST(iso) {
  return new Intl.DateTimeFormat('en-IN', {
    timeZone: 'Asia/Kolkata', weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit', hour12: true,
  }).format(new Date(iso)) + ' IST';
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function normalisePhone(raw) {
  const s = String(raw || '').trim();
  const digits = s.replace(/\D/g, '');
  let out = null;
  if (s.startsWith('+')) out = '+' + digits;
  else if (digits.length === 10) out = '+91' + digits;
  else if (digits.length >= 11 && digits.length <= 15 && !digits.startsWith('0')) out = '+' + digits; // Telegram contacts omit '+'
  return out && /^\+[1-9]\d{7,14}$/.test(out) ? out : null;
}

function maskPhone(p) { return p.slice(0, 3) + '****' + p.slice(-3); }

module.exports = { start };
