'use strict';
// Patient-chosen callback times via Cal.com, dialled by the Bolna agent at that slot.
//
// Flow: a patient books the "callback" event type on Cal.com, either through the
// public booking link (GET /scheduled-calls/link) or through this API
// (GET /scheduled-calls/slots + POST /scheduled-calls). A poller reads upcoming
// Cal.com bookings, so nothing needs a public webhook URL. At the slot start a
// local timer rechecks the booking is still accepted, then POSTs Bolna /call with
// the chat context in user_data.

const { createHmac, randomBytes, timingSafeEqual } = require('node:crypto');
const CAL = 'https://api.cal.com/v2';
const signIntake = (key, id) => createHmac('sha256', key).update('intake:' + id).digest('hex').slice(0, 32);
const BOLNA = 'https://api.bolna.ai';
const zone = 'Asia/Kolkata';
const e164 = x => typeof x === 'string' && /^\+[1-9]\d{7,14}$/.test(x);
const validId = x => typeof x === 'string' && /^[\w-]{1,100}$/.test(x);

function phoneOf(booking) {
  const a = booking.attendees?.[0] || {};
  const f = booking.bookingFieldsResponses || {};
  const loc = typeof booking.location === 'string' ? booking.location : booking.location?.phone;
  return [a.phoneNumber, f.attendeePhoneNumber, f.phone, loc].find(e164) || null;
}

function scheduledCalls({
  env = process.env, fetcher = fetch, now = Date.now,
  schedule = setTimeout, contextFor = async () => ({}), log = console.log,
  // Live result handling: bolna client (placeCall/getExecution), interpretIntake,
  // onResult(rec, result) to persist the summary, bookingFor(intakeId) for a
  // visit booked during the call.
  bolna = null, interpret = null, onResult = async () => {}, bookingFor = () => null,
  resultPollMs = 3000, resultGiveUpMs = Number(env.LIVE_INTAKE_TIMEOUT_MS) || 15 * 60000,
} = {}) {
  const apiKey = env.CAL_API_KEY;
  const eventTypeId = Number(env.CAL_CALLBACK_EVENT_ID);
  const live = env.VOICE_MODE === 'live';
  const calls = new Map(); // Cal.com booking uid -> call record
  // Cal.com metadata can be set by anyone holding the public link, so an
  // intakeId there is trusted only with our signature. Without it the call
  // still happens but is not linked to any patient's chat or memory.
  const sigKey = env.VOICE_TOOLS_SECRET || randomBytes(32).toString('hex');
  const sign = id => signIntake(sigKey, id);
  const signed = (id, sig) => validId(id) && typeof sig === 'string' && sig.length === 32 &&
    timingSafeEqual(Buffer.from(sign(id)), Buffer.from(sig));
  const enabled = Boolean(apiKey) && Number.isSafeInteger(eventTypeId) && eventTypeId > 0;

  async function cal(path, version, options = {}) {
    const r = await fetcher(CAL + path, {
      ...options, signal: AbortSignal.timeout(10000),
      headers: { Authorization: 'Bearer ' + apiKey, 'Content-Type': 'application/json', 'cal-api-version': version },
    });
    const body = await r.json().catch(() => ({}));
    if (!r.ok || body.status !== 'success') throw new Error('cal.com ' + r.status + ' ' + (body.error?.message || ''));
    return body.data;
  }

  async function dial(rec) {
    if (rec.state !== 'scheduled') return;
    rec.state = 'dialling';
    try {
      // Recheck: the patient may have cancelled or rescheduled since we polled.
      const b = await cal('/bookings/' + rec.uid, env.CAL_API_VERSION || '2024-08-13');
      if (b.status !== 'accepted' || Date.parse(b.start) !== Date.parse(rec.startsAt)) {
        rec.state = 'cancelled'; return;
      }
      const ctx = await contextFor(rec.intakeId).catch(() => ({}));
      // Keys match the variables in the Bolna "MediMitra - Patient Intake" prompt:
      // {intake_id}, {concern}, {details}, {language}. Extra keys are harmless.
      const user_data = {
        intake_id: rec.intakeId || '',
        concern: ctx.concern || ctx.summary || rec.notes || '',
        details: [ctx.summary, ctx.history].filter(Boolean).join('. ').slice(0, 2000),
        language: ctx.language || env.CALLBACK_LANGUAGE || 'hi',
        patient_name: rec.name || '',
        ...(ctx.memory_session ? {memory_session:ctx.memory_session,patient_profile:ctx.patient_profile,call_date:ctx.call_date} : {}),
        scheduled_for: new Date(rec.startsAt).toLocaleString('en-IN', { timeZone: zone }),
      };
      if (!live) {
        rec.userData = user_data; rec.mode = 'mock';
        log('[voice] simulated scheduled call', rec.uid);
        const summary = 'Simulated call. ' + (ctx.summary || user_data.concern || 'No details from chat.');
        return finish(rec, { state: 'complete', summary, unknowns: ['Medicines'], possibleEmergency: false });
      }
      rec.mode = 'live';
      const agentId = env.BOLNA_INTAKE_AGENT_ID || env.BOLNA_AGENT_ID;
      if (bolna) {
        rec.executionId = await bolna.placeCall({ agentId, to: rec.phone, from: env.BOLNA_FROM_NUMBER || undefined,
          userData: user_data, language: user_data.language });
      } else {
        const r = await fetcher(BOLNA + '/call', {
          method: 'POST', signal: AbortSignal.timeout(10000),
          headers: { Authorization: 'Bearer ' + env.BOLNA_API_KEY, 'Content-Type': 'application/json' },
          body: JSON.stringify({ agent_id: agentId, recipient_phone_number: rec.phone,
            ...(env.BOLNA_FROM_NUMBER ? { from_phone_number: env.BOLNA_FROM_NUMBER } : {}), user_data }),
        });
        const data = await r.json().catch(() => ({}));
        if (!r.ok || !data.execution_id) throw new Error('bolna ' + r.status + ' ' + (data.message || ''));
        rec.executionId = data.execution_id;
      }
      rec.state = 'queued'; rec.dialledAt = now();
      log('[voice] scheduled call placed', rec.uid, rec.executionId);
      watch(rec);
    } catch (err) {
      rec.state = 'failed'; rec.error = String(err.message || err).slice(0, 200);
      log('[voice] scheduled call failed', rec.uid, rec.error);
    }
  }

  // Stores the call outcome on the record so GET /scheduled-calls can show it.
  async function finish(rec, result) {
    if (result.state === 'complete') {
      Object.assign(rec, { state: 'completed', summary: result.summary, unknowns: result.unknowns || [],
        corrections: result.corrections || [], possibleEmergency: Boolean(result.possibleEmergency) });
      try { await onResult(rec, result); } catch (e) { log('[voice] could not save callback summary', rec.uid, e.message); }
      log('[voice] scheduled call completed', rec.uid);
    } else if (result.state === 'failed') {
      Object.assign(rec, { state: 'failed', error: String(result.error || 'call_failed').slice(0, 200) });
      log('[voice] scheduled call failed', rec.uid, rec.error);
    }
  }

  // Polls Bolna for the execution until it completes, fails or times out.
  function watch(rec) {
    const tick = async () => {
      if (rec.state !== 'queued') return;
      try {
        const result = interpret(await bolna.getExecution(rec.executionId));
        if (result.callEnded && !rec.callEndedAt) { rec.callEndedAt = now(); log('[voice] scheduled call ended, waiting for Bolna summary', rec.uid); }
        await finish(rec, result);
      } catch (e) { log('[voice] callback execution check failed', rec.uid, e.message); }
      if (rec.state !== 'queued') return;
      if (now() - rec.dialledAt > resultGiveUpMs) { Object.assign(rec, { state: 'failed', error: 'timeout' }); return; }
      schedule(tick, resultPollMs)?.unref?.();
    };
    if (bolna && interpret) schedule(tick, resultPollMs)?.unref?.();
  }

  function track(b) {
    if (calls.has(b.uid)) {
      const rec = calls.get(b.uid);
      // Rescheduled bookings keep the uid in some flows: re-arm at the new time.
      if (rec.state === 'scheduled' && Date.parse(b.start) !== Date.parse(rec.startsAt)) {
        rec.timer && clearTimeout(rec.timer); calls.delete(b.uid);
      } else return rec;
    }
    const phone = phoneOf(b);
    const allow = env.CALL_ONLY_TO ? env.CALL_ONLY_TO.split(',').map(s => s.trim()) : null;
    const rec = {
      uid: b.uid, startsAt: new Date(b.start).toISOString(), phone,
      name: b.attendees?.[0]?.name, intakeId: signed(b.metadata?.intakeId, b.metadata?.intakeSig) ? b.metadata.intakeId : null,
      notes: b.description || b.bookingFieldsResponses?.notes || '', state: 'scheduled',
    };
    if (!phone) { rec.state = 'failed'; rec.error = 'no_phone_on_booking'; }
    else if (allow && !allow.includes(phone)) { rec.state = 'failed'; rec.error = 'number_not_in_CALL_ONLY_TO'; }
    calls.set(b.uid, rec);
    if (rec.state === 'scheduled') {
      const wait = Math.max(0, Date.parse(rec.startsAt) - now());
      rec.timer = schedule(() => dial(rec), wait);
      rec.timer?.unref?.();
      log('[voice] callback armed', rec.uid, rec.startsAt, 'in', Math.round(wait / 1000) + 's');
    }
    return rec;
  }

  async function poll() {
    const q = new URLSearchParams({ status: 'upcoming', eventTypeId: String(eventTypeId), sortStart: 'asc', limit: '50' });
    const data = await cal('/bookings?' + q, env.CAL_API_VERSION || '2024-08-13');
    const list = Array.isArray(data) ? data : data?.bookings || [];
    for (const b of list) if (b?.uid && b.status === 'accepted') track(b);
    // Cancelled bookings drop out of "upcoming": stop their timers.
    const live = new Set(list.map(b => b.uid));
    for (const rec of calls.values()) if (rec.state === 'scheduled' && !live.has(rec.uid) && Date.parse(rec.startsAt) > now()) {
      clearTimeout(rec.timer); rec.state = 'cancelled';
    }
  }

  async function slots(days = 3) {
    const q = new URLSearchParams({
      eventTypeId: String(eventTypeId), start: new Date(now()).toISOString(),
      end: new Date(now() + days * 86400000).toISOString(), timeZone: zone,
    });
    const data = await cal('/slots?' + q, '2024-09-04');
    return Object.values(data || {}).flat().map(s => s.start).filter(s => Date.parse(s) > now()).slice(0, 20);
  }

  async function book({ intakeId, start, phone, name, email }) {
    const b = await cal('/bookings', env.CAL_API_VERSION || '2024-08-13', {
      method: 'POST', body: JSON.stringify({
        eventTypeId, start: new Date(start).toISOString(),
        attendee: {
          name: name || 'MediMitra patient', timeZone: zone, phoneNumber: phone,
          ...(email || env.CALCOM_TEST_EMAIL ? { email: email || env.CALCOM_TEST_EMAIL } : {}),
        },
        location: { type: 'attendeePhone', phone },
        metadata: { source: 'medimitra', ...(intakeId ? { intakeId, intakeSig: sign(intakeId) } : {}) },
      }),
    });
    if (!b?.uid || b.status !== 'accepted') throw new Error('booking_not_confirmed');
    return track({ ...b, attendees: b.attendees?.length ? b.attendees : [{ name, phoneNumber: phone }], metadata: intakeId ? { intakeId, intakeSig: sign(intakeId) } : {} });
  }

  function link(intakeId) {
    if (!env.CAL_BOOKING_URL) return null;
    const u = new URL(env.CAL_BOOKING_URL);
    if (validId(intakeId)) { u.searchParams.set('metadata[intakeId]', intakeId); u.searchParams.set('metadata[intakeSig]', sign(intakeId)); }
    return u.toString();
  }

  const view = r => {
    const out = { uid: r.uid, startsAt: r.startsAt, state: r.state, mode: r.mode, intakeId: r.intakeId,
      phone: r.phone ? r.phone.slice(0, 3) + '****' + r.phone.slice(-3) : null, executionId: r.executionId, error: r.error };
    if (r.state === 'queued' && r.callEndedAt) out.callEnded = true;
    if (r.state === 'completed') {
      Object.assign(out, { summary: r.summary, unknowns: r.unknowns, possibleEmergency: r.possibleEmergency });
      const booking = r.intakeId ? bookingFor(r.intakeId) : null; // Booked during the call via /tools/book.
      if (booking) out.booking = booking;
    }
    return out;
  };

  function start(intervalMs = Number(env.CAL_POLL_MS || 30000)) {
    if (!enabled) { log('[voice] Cal.com callbacks off (set CAL_API_KEY and CAL_CALLBACK_EVENT_ID)'); return; }
    const tick = () => poll().catch(e => log('[voice] cal.com poll failed', e.message));
    tick(); setInterval(tick, intervalMs).unref();
    log('[voice] Cal.com callbacks on,', live ? 'live Bolna' : 'mock', 'mode');
  }

  function routes(app) {
    app.get('/scheduled-calls', (_, res) => res.json({ enabled, calls: [...calls.values()].map(view) }));
    app.get('/scheduled-calls/link', (req, res) => {
      const url = link(req.query.intakeId);
      url ? res.json({ url }) : res.status(503).json({ error: 'CAL_BOOKING_URL not set' });
    });
    app.get('/scheduled-calls/slots', async (_, res) => {
      if (!enabled) return res.status(503).json({ error: 'cal_disabled' });
      try { res.json({ slots: await slots() }); } catch (e) { res.status(502).json({ error: 'cal_unavailable' }); }
    });
    app.post('/scheduled-calls', async (req, res) => {
      if (!enabled) return res.status(503).json({ error: 'cal_disabled' });
      const { intakeId, start, phone, name } = req.body || {};
      if ((intakeId != null && !validId(intakeId)) || !Number.isFinite(Date.parse(start)) || !e164(phone) ||
        (name != null && (typeof name !== 'string' || name.length > 100))) return res.status(400).json({ error: 'invalid_input' });
      try { res.status(201).json(view(await book({ intakeId, start, phone, name }))); }
      catch (e) { res.status(502).json({ error: 'cal_booking_failed', detail: String(e.message).slice(0, 200) }); }
    });
    app.post('/scheduled-calls/poll', async (_, res) => {
      if (!enabled) return res.status(503).json({ error: 'cal_disabled' });
      try { await poll(); res.json({ ok: true, calls: [...calls.values()].map(view) }); }
      catch { res.status(502).json({ error: 'cal_unavailable' }); }
    });
  }

  return { routes, start, poll, book, slots, link, dial, calls, enabled };
}

module.exports = { scheduledCalls, phoneOf, signIntake };
