'use strict';
// Runs voice/ against a fake Bolna API and a fake clinic. No real calls.
const test = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('../server.js');
const { interpretIntake } = require('../bolna.js');

const BOLNA = 'https://bolna.test';
const CLINIC = 'http://clinic.test';
const json = (status, data) => new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });
const quiet = { log() {}, error() {} };

function fakes() {
  const calls = [];
  const executions = new Map();
  const state = { callStatus: 200, failLanguage: false, unreachable: false, clinicSlots: [], booking: { status: 201, data: { status: 'confirmed', bookingId: 'b-1' } } };
  async function fetcher(url, options = {}) {
    const body = options.body ? JSON.parse(options.body) : undefined;
    calls.push({ url, method: options.method || 'GET', headers: options.headers, body });
    if (url === BOLNA + '/call') {
      if (state.unreachable) throw new TypeError('fetch failed');
      if (state.failLanguage && body.agent_data) return json(400, { message: 'bad language' });
      if (state.callStatus !== 200) return json(state.callStatus, { message: 'nope' });
      const id = 'exec-' + calls.filter(c => c.url === BOLNA + '/call').length;
      executions.set(id, { id, status: 'queued' });
      return json(200, { message: 'done', status: 'queued', execution_id: id });
    }
    if (url.startsWith(BOLNA + '/executions/')) {
      const ex = executions.get(decodeURIComponent(url.slice((BOLNA + '/executions/').length)));
      return ex ? json(200, ex) : json(404, { message: 'missing' });
    }
    if (url.startsWith(CLINIC + '/slots')) return json(200, { slots: state.clinicSlots });
    if (url === CLINIC + '/bookings') return json(state.booking.status, state.booking.data);
    throw new Error('unexpected fetch ' + url);
  }
  return { fetcher, calls, executions, state };
}

const liveEnv = {
  VOICE_MODE: 'live', BOLNA_API_KEY: 'test-key', BOLNA_API_URL: BOLNA,
  BOLNA_INTAKE_AGENT_ID: 'intake-agent', BOLNA_BRIEFING_AGENT_ID: 'briefing-agent',
  TEST_PATIENT_PHONE: '+911111111111', TEST_DOCTOR_PHONE: '+912222222222',
  VOICE_TOOLS_SECRET: 'tools-secret', CLINIC_URL: CLINIC,
};

async function start(t, options) {
  let clock = 1_000_000;
  const memoryUpdates = [];
  const memory = Promise.resolve({ update: async (...args) => { memoryUpdates.push(args); return {}; } });
  const app = createApp({ memory, log: quiet, now: () => clock, mockDelayMs: 10, ...options });
  const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  t.after(() => server.close());
  const base = 'http://127.0.0.1:' + server.address().port;
  const send = async (method, path, body, headers = {}) => {
    const r = await fetch(base + path, { method, headers: { 'Content-Type': 'application/json', ...headers }, body: body && JSON.stringify(body) });
    return { status: r.status, data: await r.json() };
  };
  return { send, memoryUpdates, tick: ms => { clock += ms; } };
}

const intake = { intakeId: 'i1', concern: 'knee pain', details: 'stairs hurt', language: 'kn', consent: true };
const completed = (extracted) => ({ status: 'completed', extracted_data: extracted });

test('live intake places one Bolna call with the agent variables and language', async (t) => {
  const f = fakes();
  const { send } = await start(t, { env: liveEnv, fetcher: f.fetcher });
  const r = await send('POST', '/intakes', intake);
  assert.equal(r.status, 202);
  assert.deepEqual(r.data, { intakeId: 'i1', status: 'pending', mode: 'live' });
  const call = f.calls.find(c => c.url === BOLNA + '/call');
  assert.equal(call.headers.Authorization, 'Bearer test-key');
  assert.deepEqual(call.body, {
    agent_id: 'intake-agent', recipient_phone_number: '+911111111111',
    user_data: { intake_id: 'i1', concern: 'knee pain', details: 'stairs hurt', language: 'kn' },
    agent_data: { language: 'kn' },
  });
  const again = await send('POST', '/intakes', intake);
  assert.equal(again.status, 202);
  assert.equal(f.calls.filter(c => c.url === BOLNA + '/call').length, 1, 'retry must not redial');
});

test('live intake retries without the language override when Bolna rejects it', async (t) => {
  const f = fakes();
  f.state.failLanguage = true;
  const { send } = await start(t, { env: liveEnv, fetcher: f.fetcher });
  assert.equal((await send('POST', '/intakes', intake)).status, 202);
  const posts = f.calls.filter(c => c.url === BOLNA + '/call');
  assert.equal(posts.length, 2);
  assert.equal(posts[1].body.agent_data, undefined);
});

test('live intake stays pending until completed, then returns extractions and saves to memory', async (t) => {
  const f = fakes();
  const { send, memoryUpdates, tick } = await start(t, { env: liveEnv, fetcher: f.fetcher });
  await send('POST', '/intakes', intake);
  f.executions.get('exec-1').status = 'call-disconnected';
  assert.equal((await send('GET', '/intakes/i1')).data.status, 'pending');
  Object.assign(f.executions.get('exec-1'), completed({ Intake: {
    Summary: { status: 'completed', subjective: 'Right knee pain since Saturday, worse going downstairs.' },
    Unknowns: { status: 'completed', subjective: 'Medicines, previous injuries' },
    'Possible emergency': { status: 'completed', objective: 'no' },
    'Visit purpose': { status: 'completed', subjective: 'Wants advice on managing stairs.' },
    'In person appointment': { status: 'completed', objective: 'Yes' },
  } }));
  tick(2000);
  const r = await send('GET', '/intakes/i1');
  assert.deepEqual(r.data, { intakeId: 'i1', status: 'complete', mode: 'live',
    summary: 'Right knee pain since Saturday, worse going downstairs.', unknowns: ['Medicines', 'previous injuries'],
    visitPurpose: 'Wants advice on managing stairs.', inPersonAppointment: 'yes' });
  assert.equal(memoryUpdates.at(-1)[1], 'Right knee pain since Saturday, worse going downstairs.');
});

test('unanswered, voicemail and empty calls fail instead of inventing a summary', () => {
  assert.deepEqual(interpretIntake({ status: 'no-answer', termination_reason: 'no_answer' }), { state: 'failed', error: 'no_answer' });
  assert.deepEqual(interpretIntake({ status: 'busy' }), { state: 'failed', error: 'busy' });
  assert.deepEqual(interpretIntake({ status: 'completed', answered_by_voice_mail: true }), { state: 'failed', error: 'voicemail' });
  assert.deepEqual(interpretIntake(completed({ Intake: { Summary: { status: 'skipped', status_reason: 'no_user_turn' } } })), { state: 'failed', error: 'no_summary' });
  assert.deepEqual(interpretIntake({ status: 'in-progress' }), { state: 'pending' });
  const emergency = interpretIntake(completed({ X: { summary: { subjective: 'Chest pain' }, possible_emergency: { objective: true }, unknowns: { subjective: 'None' } } }));
  assert.equal(emergency.possibleEmergency, true);
  assert.deepEqual(emergency.unknowns, []);
});

test('a failed live call can be retried and redials', async (t) => {
  const f = fakes();
  const { send, tick } = await start(t, { env: liveEnv, fetcher: f.fetcher });
  await send('POST', '/intakes', intake);
  Object.assign(f.executions.get('exec-1'), { status: 'no-answer', termination_reason: 'no_answer' });
  const r = await send('GET', '/intakes/i1');
  assert.equal(r.data.status, 'failed');
  assert.equal(r.data.error, 'no_answer');
  tick(2000);
  assert.equal((await send('POST', '/intakes', intake)).data.status, 'pending');
  assert.equal(f.calls.filter(c => c.url === BOLNA + '/call').length, 2);
});

test('a live intake that never finishes times out', async (t) => {
  const f = fakes();
  const { send, tick } = await start(t, { env: liveEnv, fetcher: f.fetcher });
  await send('POST', '/intakes', intake);
  tick(11 * 60000);
  const r = await send('GET', '/intakes/i1');
  assert.deepEqual([r.data.status, r.data.error], ['failed', 'timeout']);
});

test('a call Bolna refuses returns 502 and leaves no record', async (t) => {
  const f = fakes();
  f.state.callStatus = 402;
  const { send } = await start(t, { env: liveEnv, fetcher: f.fetcher });
  const r = await send('POST', '/intakes', { ...intake, language: 'xx' });
  assert.deepEqual([r.status, r.data.error], [502, 'call_not_started']);
  assert.equal((await send('GET', '/intakes/i1')).status, 404);
});

test('live briefing calls the doctor once per booking with booking_id and brief', async (t) => {
  const f = fakes();
  const { send } = await start(t, { env: liveEnv, fetcher: f.fetcher });
  const body = { bookingId: 'b1', intakeId: 'i1', brief: 'Right knee pain.' };
  const [a, b] = await Promise.all([send('POST', '/briefings', body), send('POST', '/briefings', body)]);
  assert.deepEqual(a.data, { bookingId: 'b1', status: 'queued', mode: 'live' });
  assert.equal(a.status, 202); assert.equal(b.status, 202);
  const posts = f.calls.filter(c => c.url === BOLNA + '/call');
  assert.equal(posts.length, 1);
  assert.deepEqual(posts[0].body, { agent_id: 'briefing-agent', recipient_phone_number: '+912222222222', user_data: { booking_id: 'b1', brief: 'Right knee pain.' } });
});

test('briefing result reports completed Bolna extractions for the booking', async(t)=>{
  const f=fakes();
  const {send}=await start(t,{env:liveEnv,fetcher:f.fetcher});
  await send('POST','/briefings',{bookingId:'b1',intakeId:'i1',brief:'Test brief'});
  f.executions.set('exec-1',{status:'completed',extracted_data:{Briefing:{
    briefing_delivered:{objective:true},doctor_requests:{subjective:'Review notes'}
  }}});
  const result=await send('GET','/briefings/b1');
  assert.equal(result.data.status,'complete');
  assert.equal(result.data.delivered,true);
  assert.equal(result.data.doctorRequests,'Review notes');
  assert.equal((await send('GET','/briefings/missing')).status,404);
});

test('briefing retries redial after a definite failure but never after an uncertain one', async (t) => {
  const f = fakes();
  const { send } = await start(t, { env: liveEnv, fetcher: f.fetcher });
  f.state.callStatus = 500;
  assert.equal((await send('POST', '/briefings', { bookingId: 'b1', intakeId: 'i1', brief: 'x' })).status, 502);
  f.state.callStatus = 200;
  assert.equal((await send('POST', '/briefings', { bookingId: 'b1', intakeId: 'i1', brief: 'x' })).status, 202);
  f.state.unreachable = true;
  const unsure = await send('POST', '/briefings', { bookingId: 'b2', intakeId: 'i1', brief: 'x' });
  assert.deepEqual([unsure.status, unsure.data.error], [502, 'briefing_status_unknown']);
  f.state.unreachable = false;
  assert.equal((await send('POST', '/briefings', { bookingId: 'b2', intakeId: 'i1', brief: 'x' })).status, 502);
  assert.equal(f.calls.filter(c => c.url === BOLNA + '/call' && c.body.user_data.booking_id === 'b2').length, 1);
});

test('mock mode is unchanged: no Bolna calls, simulated briefing', async (t) => {
  const f = fakes();
  const { send } = await start(t, { env: {}, fetcher: f.fetcher });
  assert.equal((await send('POST', '/intakes', intake)).data.mode, 'mock');
  assert.deepEqual((await send('POST', '/briefings', { bookingId: 'b1', intakeId: 'i1', brief: 'x' })).data, { bookingId: 'b1', status: 'simulated', mode: 'mock' });
  await new Promise(r => setTimeout(r, 30));
  assert.equal((await send('GET', '/intakes/i1')).data.status, 'complete');
  assert.equal(f.calls.length, 0);
});

test('doctor questions from a live briefing call reach the patient and answers go to the record', async (t) => {
  const f = fakes();
  const saved = [];
  const memory = Promise.resolve({ forPatient: id => ({ update: async (...args) => { saved.push([id, ...args]); return {}; } }) });
  const { send, tick } = await start(t, { env: liveEnv, fetcher: f.fetcher, memory });
  await send('POST', '/briefings', { bookingId: 'b1', intakeId: 'i1', patientId: 'p1', brief: 'Right knee pain. Unknown: medicines.' });
  assert.equal(f.calls.at(-1).body.user_data.patient_id, undefined); // The doctor call carries no patient ID.
  assert.deepEqual((await send('GET', '/briefings/b1')).data, { bookingId: 'b1', executionId: 'exec-1', status: 'pending', delivered: null, doctorRequests: null, questions: [], answers: [] });
  f.executions.set('exec-1', completed({ Briefing: { 'Doctor questions': { objective: '1. Any knee injury before?\n2. Which painkillers, and how often? Does it swell' } } }));
  tick(20000);
  const done = (await send('GET', '/briefings/b1')).data;
  assert.equal(done.status, 'complete');
  assert.deepEqual(done.questions, ['Any knee injury before?', 'Which painkillers, and how often?', 'Does it swell']);
  assert.equal((await send('POST', '/briefings/b1/answers', { answers: [{ question: 'Not asked?', answer: 'x' }] })).status, 400);
  const r = await send('POST', '/briefings/b1/answers', { answers: [{ question: 'Any knee injury before?', answer: ' No, never ' }] });
  assert.equal(r.data.savedToRecord, true);
  assert.deepEqual(r.data.answers, [{ question: 'Any knee injury before?', answer: 'No, never' }]);
  assert.equal(saved.length, 1);
  assert.deepEqual(saved[0].slice(0, 3), ['p1', 'i1', `Patient's answer to the doctor's question "Any knee injury before?": No, never`]);
  await send('POST', '/briefings/b1/answers', { answers: [{ question: 'Any knee injury before?', answer: 'No, never' }] });
  assert.equal(saved.length, 1); // Same answer again is not saved twice.
});

test('briefing with no open questions, a failed call, and an unknown booking', async (t) => {
  const f = fakes();
  const { send, tick } = await start(t, { env: liveEnv, fetcher: f.fetcher });
  assert.equal((await send('GET', '/briefings/nope')).status, 404);
  await send('POST', '/briefings', { bookingId: 'b1', intakeId: 'i1', brief: 'x' });
  await send('POST', '/briefings', { bookingId: 'b2', intakeId: 'i1', brief: 'x' });
  f.executions.set('exec-1', completed({ Briefing: { doctor_questions: { objective: 'none' } } }));
  f.executions.set('exec-2', { status: 'no-answer' });
  tick(20000);
  assert.deepEqual((await send('GET', '/briefings/b1')).data, { bookingId: 'b1', executionId: 'exec-1', status: 'complete', delivered: null, doctorRequests: null, questions: [], answers: [] });
  assert.deepEqual((await send('GET', '/briefings/b2')).data.status, 'failed');
  assert.equal((await send('POST', '/briefings/b2/answers', { answers: [{ question: 'q', answer: 'a' }] })).status, 404);
});

test('mock briefing asks about what the brief lists as unknown', async (t) => {
  const { send } = await start(t, { env: {}, fetcher: fakes().fetcher });
  await send('POST', '/briefings', { bookingId: 'b1', intakeId: 'i1', brief: 'Patient reports: knee pain. Unknown: Medicines, Allergies.' });
  await new Promise(r => setTimeout(r, 30));
  const q = (await send('GET', '/briefings/b1')).data;
  assert.equal(q.status, 'complete');
  assert.deepEqual(q.questions, ['The doctor asked about "Medicines". What can you tell them?', 'The doctor asked about "Allergies". What can you tell them?']);
  const r = await send('POST', '/briefings/b1/answers', { answers: [{ question: q.questions[0], answer: 'None' }] });
  assert.equal(r.status, 200);
  assert.equal(r.data.savedToRecord, false); // No patient ID, so nothing to save to.
});

test('live mode refuses to start without its settings', () => {
  assert.throws(() => createApp({ env: { VOICE_MODE: 'live' }, memory: Promise.resolve(null), log: quiet }), /BOLNA_API_KEY/);
  assert.throws(() => createApp({ env: { ...liveEnv, TEST_PATIENT_PHONE: '98765' }, memory: Promise.resolve(null), log: quiet }), /E\.164/);
});

test('booking tools: secret required, known intakes only, slots and booking go through the clinic', async (t) => {
  const f = fakes();
  f.state.clinicSlots = [
    { slotId: 's2', doctor: 'Dr B', language: 'en', startsAt: '2026-12-21T05:15:00.000Z' },
    { slotId: 's1', doctor: 'Dr A', language: 'en', startsAt: '2026-12-21T04:45:00.000Z' },
  ];
  const { send } = await start(t, { env: liveEnv, fetcher: f.fetcher });
  const auth = { Authorization: 'Bearer tools-secret' };
  assert.equal((await send('POST', '/tools/slots', { intake_id: 'i1', language: 'en' })).status, 401);
  assert.equal((await send('POST', '/tools/slots', { intake_id: 'nope', language: 'en' }, auth)).data.error, 'unknown_intake');
  await send('POST', '/intakes', intake);
  const slots = await send('POST', '/tools/slots', { intake_id: 'i1', language: 'en' }, auth);
  assert.equal(slots.data.ok, true);
  assert.deepEqual(slots.data.slots.map(s => s.slot_id), ['s1', 's2']);
  assert.match(slots.data.slots[0].time, /21 December.*10:15.*IST/i);
  const booked = await send('POST', '/tools/book', { intake_id: 'i1', slot_id: 's1', language: 'en', summary: 'Right knee pain.', unknowns: 'Medicines, none' }, auth);
  assert.deepEqual([booked.data.ok, booked.data.status, booked.data.doctor], [true, 'confirmed', 'Dr A']);
  const sent = f.calls.find(c => c.url === CLINIC + '/bookings').body;
  assert.deepEqual(sent, { intakeId: 'i1', slotId: 's1', language: 'en', summary: 'Right knee pain.', unknowns: ['Medicines'] });
  const view = await send('GET', '/intakes/i1');
  assert.deepEqual(view.data.booking, { bookingId: 'b-1', slotId: 's1', doctor: 'Dr A', startsAt: '2026-12-21T04:45:00.000Z' });
  f.state.booking = { status: 409, data: { error: 'slot_taken' } };
  const again = await send('POST', '/tools/book', { intake_id: 'i1', slot_id: 's2', language: 'en', summary: 'x', unknowns: '' }, auth);
  assert.equal(again.data.status, 'already_booked');
});

test('booking tools report a taken slot so the agent offers new times', async (t) => {
  const f = fakes();
  f.state.booking = { status: 409, data: { error: 'slot_taken' } };
  const { send } = await start(t, { env: liveEnv, fetcher: f.fetcher });
  await send('POST', '/intakes', intake);
  const r = await send('POST', '/tools/book', { intake_id: 'i1', slot_id: 's1', language: 'en', summary: 'x', unknowns: '' }, { Authorization: 'Bearer tools-secret' });
  assert.deepEqual([r.data.ok, r.data.error], [false, 'slot_taken']);
});

test('patient IDs scope memory, block a different patient on the same intake and reach the clinic', async (t) => {
  const f = fakes();
  const scoped = [];
  const memory = Promise.resolve({ update: async () => ({}), forPatient: (id) => ({ update: async (...a) => { scoped.push([id, ...a]); return {}; } }) });
  const { send } = await start(t, { env: liveEnv, fetcher: f.fetcher, memory });
  await send('POST', '/intakes', { ...intake, patientId: 'web-abc' });
  assert.equal(scoped[0][0], 'web-abc');
  const other = await send('POST', '/intakes', { ...intake, patientId: 'tg-xyz' });
  assert.deepEqual([other.status, other.data.error], [409, 'intake_patient_mismatch']);
  await send('POST', '/tools/book', { intake_id: 'i1', slot_id: 's1', language: 'en', summary: 'x', unknowns: '' }, { Authorization: 'Bearer tools-secret' });
  assert.equal(f.calls.find(c => c.url === CLINIC + '/bookings').body.patientId, 'web-abc');
});

test('visit purpose fields: unclear answers become not_sure', () => {
  const r = interpretIntake(completed({ Intake: { summary: { subjective: 'Knee pain.' }, 'in person appointment': { objective: 'Not sure' } } }));
  assert.equal(r.inPersonAppointment, 'not_sure');
  assert.equal(r.visitPurpose, '');
  assert.equal(interpretIntake(completed({ I: { summary: { subjective: 'x' }, in_person_appointment: { objective: 'No' } } })).inPersonAppointment, 'no');
});

// --- Emergencies: the doctor still gets a normal briefing call ---
const briefingCalls = (f) => f.calls.filter(c => c.url === BOLNA + '/call' && c.body.agent_id === 'briefing-agent');

test('an emergency found during the intake call briefs the doctor once, with what triggered it', async (t) => {
  const f = fakes();
  const { send, tick } = await start(t, { env: liveEnv, fetcher: f.fetcher });
  await send('POST', '/intakes', intake);
  Object.assign(f.executions.get('exec-1'), completed({ Intake: {
    summary: { subjective: 'Knee pain since Saturday; today sudden chest pain while climbing stairs.' },
    'possible emergency': { objective: 'Yes' },
    'emergency reason': { subjective: 'Sudden chest pain spreading to the left arm' },
    unknowns: { subjective: 'Medicines' },
  } }));
  const r = await send('GET', '/intakes/i1');
  assert.deepEqual([r.data.status, r.data.possibleEmergency], ['complete', true]);
  await new Promise(res => setImmediate(res));
  const calls = briefingCalls(f);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].body.recipient_phone_number, '+912222222222');
  assert.equal(calls[0].body.user_data.booking_id, 'emergency-i1');
  const brief = calls[0].body.user_data.brief;
  assert.match(brief, /^Possible emergency reported during the intake call; the patient was told to call 108 or 112/);
  assert.match(brief, /What triggered it: Sudden chest pain spreading to the left arm\./);
  assert.match(brief, /Patient reports: Knee pain since Saturday; today sudden chest pain while climbing stairs\./);
  assert.match(brief, /Still unknown: Medicines\. Patient prefers Kannada\./);
  tick(2000);
  await send('GET', '/intakes/i1');
  // A then shows the emergency stop and reports it too: no second doctor call.
  const again = await send('POST', '/emergencies', { intakeId: 'i1', concern: 'knee pain', trigger: '' });
  assert.deepEqual([again.status, again.data.status], [202, 'queued']);
  assert.equal(briefingCalls(f).length, 1);
});

test('an emergency that ends the call before the read-back still completes and briefs with the chat details', async (t) => {
  const f = fakes();
  const { send } = await start(t, { env: liveEnv, fetcher: f.fetcher });
  await send('POST', '/intakes', intake);
  Object.assign(f.executions.get('exec-1'), completed({ Intake: {
    summary: { subjective: '' }, 'possible emergency': { objective: 'Yes' },
    'emergency reason': { subjective: 'Cannot breathe properly' },
  } }));
  const r = await send('GET', '/intakes/i1');
  assert.equal(r.data.status, 'complete');
  assert.equal(r.data.summary, 'The call stopped early for a possible emergency: Cannot breathe properly.');
  await new Promise(res => setImmediate(res));
  const brief = briefingCalls(f)[0].body.user_data.brief;
  assert.match(brief, /What triggered it: Cannot breathe properly\. Patient said: knee pain\. stairs hurt\./);
});

test('no emergency means an ordinary intake brief, not an emergency one', async (t) => {
  const f = fakes();
  const { send } = await start(t, { env: liveEnv, fetcher: f.fetcher });
  await send('POST', '/intakes', intake);
  Object.assign(f.executions.get('exec-1'), completed({ I: { summary: { subjective: 'Knee pain.' }, 'possible emergency': { objective: 'No' } } }));
  await send('GET', '/intakes/i1');
  await new Promise(res => setImmediate(res));
  assert.deepEqual(briefingCalls(f).map(c => c.body.user_data.booking_id), ['intake-i1']);
  assert.doesNotMatch(briefingCalls(f)[0].body.user_data.brief, /emergency/i);
});

test('a red flag in chat briefs the doctor with the trigger and what the patient said so far', async (t) => {
  const f = fakes();
  const { send } = await start(t, { env: liveEnv, fetcher: f.fetcher });
  const body = { intakeId: 'tg-1', patientId: 'tg-abc', concern: 'fever', details: 'Fever since 2 days. Took paracetamol',
    trigger: 'now I have chest pain and cannot breathe', language: 'ta' };
  const r = await send('POST', '/emergencies', body);
  assert.deepEqual(r.data, { intakeId: 'tg-1', status: 'queued', mode: 'live' });
  const calls = briefingCalls(f);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].body.user_data.brief,
    'Possible emergency reported in the chat; the patient was told to call 108 or 112, or go to the nearest emergency department. ' +
    'What triggered it: now I have chest pain and cannot breathe. Patient said: fever. Fever since 2 days. Took paracetamol. Patient prefers Tamil.');
  await send('POST', '/emergencies', body);
  assert.equal(briefingCalls(f).length, 1, 'once per intake');
  assert.equal((await send('POST', '/emergencies', { intakeId: 'x', concern: '' })).status, 400);
});

test('chat emergencies in mock mode are simulated, and another patient cannot use the intake', async (t) => {
  const f = fakes();
  const { send } = await start(t, { env: {}, fetcher: f.fetcher });
  assert.equal((await send('POST', '/intakes', intake)).status, 202);
  const other = await send('POST', '/emergencies', { intakeId: 'i1', patientId: 'web-2', concern: 'x' });
  assert.equal(other.status, 409);
  const r = await send('POST', '/emergencies', { intakeId: 'i1', concern: 'knee pain', trigger: 'fainted' });
  assert.deepEqual(r.data, { intakeId: 'i1', status: 'simulated', mode: 'mock' });
  assert.equal(f.calls.length, 0);
});

test('a hung-up call that Bolna is still summarising is pending with callEnded', () => {
  const { interpretIntake } = require('../bolna');
  assert.deepEqual(interpretIntake({ status: 'call-disconnected' }), { state: 'pending', callEnded: true });
});

// Post-visit: Doctor Debrief -> follow-up job -> Patient Follow-up call.
const MEMORY = 'http://memory.test';
function withMemory(f, { jobs = [] } = {}) {
  const posts = [];
  const fetcher = async (url, options = {}) => {
    if (!url.startsWith(MEMORY)) return f.fetcher(url, options);
    const body = JSON.parse(options.body);
    posts.push({ path: url.slice(MEMORY.length), auth: options.headers.Authorization, body });
    if (url.endsWith('/v1/followups')) return json(201, { id: 'job-1', status: 'pending', dueAt: body.dueAt });
    if (url.endsWith('/v1/followups/due')) return json(200, { jobs: jobs.splice(0) });
    return json(200, { ok: true });
  };
  return { fetcher, posts };
}
const debriefEnv = { ...liveEnv, BOLNA_DEBRIEF_AGENT_ID: 'debrief-agent', BOLNA_FOLLOWUP_AGENT_ID: 'followup-agent',
  MEMORY_URL: MEMORY, MEMORY_TOKEN: 'voice-token', DOCTOR_MEMORY_TOKEN: 'doctor-token', FOLLOWUPS_ENABLED: '1' };
const visit = { bookingId: 'b1', intakeId: 'i1', patientId: 'tg-0123456789abcdef', patientName: 'Ravi', doctor: 'Dr A',
  startsAt: '2026-12-20T17:00:00+05:30', language: 'kn', brief: 'Right knee pain.', concern: 'Right knee pain on stairs.' };

test('debrief calls the doctor with the shared case context and schedules the confirmed follow-up', async (t) => {
  const f = fakes();
  const m = withMemory(f);
  const { send, tick } = await start(t, { env: debriefEnv, fetcher: m.fetcher, memory: Promise.resolve(null) });
  const r = await send('POST', '/debriefs', visit);
  assert.deepEqual(r.data, { bookingId: 'b1', status: 'queued', mode: 'live' });
  assert.equal((await send('POST', '/debriefs', visit)).status, 202);
  const calls = f.calls.filter(c => c.url === BOLNA + '/call');
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].body, { agent_id: 'debrief-agent', recipient_phone_number: '+912222222222',
    user_data: { booking_id: 'b1', patient_name: 'Ravi', patient_language: 'Kannada', brief: 'Right knee pain.' } });
  assert.equal((await send('GET', '/debriefs/b1')).data.status, 'pending');
  f.executions.set('exec-1', completed({ Debrief: { instructions: { subjective: 'Medicines: Tab Paracetamol 650 mg after food, twice a day, 5 days.' },
    doctor_confirmed: { objective: 'Yes' }, followup_in_days: { subjective: '7' } } }));
  tick(20000);
  const done = (await send('GET', '/debriefs/b1')).data;
  assert.equal(done.status, 'complete');
  assert.equal(done.instructions, 'Medicines: Tab Paracetamol 650 mg after food, twice a day, 5 days.');
  assert.deepEqual(done.followup, { status: 'scheduled', id: 'job-1', dueAt: '2026-12-27T04:30:00.000Z' }); // 10:00 IST, 7 days on
  const job = m.posts.find(p => p.path === '/v1/followups');
  assert.equal(job.auth, 'Bearer doctor-token');
  assert.deepEqual(job.body, { patientId: visit.patientId, encounterId: 'i1', instructions: done.instructions, dueAt: '2026-12-27T04:30:00.000Z', language: 'kn' });
});

test('an unconfirmed debrief is held for review and never shared', async (t) => {
  const f = fakes();
  const m = withMemory(f);
  const { send, tick } = await start(t, { env: debriefEnv, fetcher: m.fetcher, memory: Promise.resolve(null) });
  await send('POST', '/debriefs', visit);
  f.executions.set('exec-1', completed({ Debrief: { instructions: { subjective: 'Rest.' }, doctor_confirmed: { objective: 'No' } } }));
  tick(20000);
  const r = (await send('GET', '/debriefs/b1')).data;
  assert.deepEqual([r.status, r.instructions], ['needs_review', undefined]);
  assert.equal(m.posts.length, 0);
  assert.equal((await send('POST', '/debriefs', { ...visit, bookingId: 'b2', language: 'xx' })).status, 400);
  assert.equal((await send('GET', '/debriefs/none')).status, 404);
});

test('live debrief needs its agent configured', async (t) => {
  const { send } = await start(t, { env: liveEnv, fetcher: fakes().fetcher });
  assert.deepEqual((await send('POST', '/debriefs', visit)).data, { error: 'debrief_not_configured' });
});

test('follow-up call uses the variables the agent prompt expects and saves the reply', async (t) => {
  const f = fakes();
  const job = { id: 'job-1', patientId: visit.patientId, encounterId: 'i1', instructions: 'Rest for a week.', language: 'kn' };
  const m = withMemory(f, { jobs: [job] });
  const app = createApp({ env: debriefEnv, fetcher: m.fetcher, memory: Promise.resolve(null), log: quiet, mockDelayMs: 10 });
  const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  t.after(() => server.close());
  await fetch(`http://127.0.0.1:${server.address().port}/debriefs`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(visit) });
  await app.locals.followups.tick();
  const call = f.calls.filter(c => c.url === BOLNA + '/call').at(-1);
  assert.equal(call.body.agent_id, 'followup-agent');
  assert.equal(call.body.recipient_phone_number, '+911111111111'); // Test patient only, without a recipients file.
  assert.deepEqual(call.body.agent_data, { language: 'kn' });
  assert.deepEqual({ ...call.body.user_data }, { followup_id: 'job-1', patient_id: visit.patientId, encounter_id: 'i1', language: 'kn',
    instructions: 'Rest for a week.', patient_name: 'Ravi', doctor_name: 'A', booking_id: 'b1', concern: 'Right knee pain on stairs.' });
  assert.deepEqual(m.posts.filter(p => p.path === '/v1/followups/status').map(p => p.body.status), ['dispatching', 'queued']);
  f.executions.set('exec-2', completed({ 'Follow-up': { understood_instructions: { objective: 'Yes' }, warning_signs_reported: { objective: 'Yes' },
    warning_details: { subjective: 'Knee very swollen and hot' }, patient_questions: { subjective: 'Can I take it with milk?' } } }));
  await app.locals.followups.tick();
  const saved = m.posts.find(p => p.path === '/v1/updates');
  assert.equal(saved.auth, 'Bearer voice-token');
  assert.equal(saved.body.encounterId, 'i1');
  assert.match(saved.body.text, /Understood: yes\. Questions for the doctor: Can I take it with milk\? CLINICIAN REVIEW NEEDED: .*Knee very swollen and hot/);
});

test('mock debrief completes with labelled sample instructions', async (t) => {
  const { send } = await start(t, { env: {}, fetcher: fakes().fetcher });
  assert.deepEqual((await send('POST', '/debriefs', visit)).data, { bookingId: 'b1', status: 'simulated', mode: 'mock' });
  await new Promise(r => setTimeout(r, 30));
  const r = (await send('GET', '/debriefs/b1')).data;
  assert.equal(r.status, 'complete');
  assert.match(r.instructions, /^Simulated visit notes/);
  assert.equal(r.followup.reason, 'memory_not_configured');
});

test('a finished non-emergency intake briefs the doctor once, even with no booking', async (t) => {
  const f = fakes();
  const { send, tick } = await start(t, { env: liveEnv, fetcher: f.fetcher });
  await send('POST', '/intakes', intake);
  Object.assign(f.executions.get('exec-1'), completed({ Intake: {
    summary: { subjective: 'Right knee pain since Saturday, worse on stairs.' },
    corrections: { subjective: 'none' },
    unknowns: { subjective: 'Medicines' },
    'visit purpose': { subjective: 'Advice on managing stairs' },
    'in person appointment': { objective: 'Not sure' },
    'possible emergency': { objective: 'No' },
  } }));
  const r = await send('GET', '/intakes/i1');
  assert.equal(r.data.status, 'complete');
  await new Promise(res => setImmediate(res));
  const calls = briefingCalls(f);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].body.user_data.booking_id, 'intake-i1');
  assert.equal(calls[0].body.user_data.brief, 'Patient reports: Right knee pain since Saturday, worse on stairs. Still unknown: Medicines. Main question: Advice on managing stairs. The patient is not sure about an in-person appointment; no visit is booked yet. Patient prefers Kannada.');
  tick(2000);
  await send('GET', '/intakes/i1');
  assert.equal(briefingCalls(f).length, 1);
});

test('BRIEF_DOCTOR_AFTER_INTAKE=off keeps doctor calls to bookings and emergencies', async (t) => {
  const f = fakes();
  const { send } = await start(t, { env: { ...liveEnv, BRIEF_DOCTOR_AFTER_INTAKE: 'off' }, fetcher: f.fetcher });
  await send('POST', '/intakes', intake);
  Object.assign(f.executions.get('exec-1'), completed({ Intake: { summary: { subjective: 'Knee pain.' } } }));
  await send('GET', '/intakes/i1');
  await new Promise(res => setImmediate(res));
  assert.equal(briefingCalls(f).length, 0);
});

test('restart and memory outage retry the confirmed note without calling again', async t => {
  const fs = require('node:fs');
  const dir = fs.mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'doctor-call-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const env = { ...debriefEnv, DEBRIEF_STATE_FILE: dir + '/calls.json' };
  const f = fakes();
  let offline = true;
  const writes = [];
  const fetcher = async (url, options) => {
    if (url !== MEMORY + '/v1/doctor-notes') return f.fetcher(url, options);
    writes.push(JSON.parse(options.body));
    return offline ? json(503, {error:'unavailable'}) : json(200, {ok:true});
  };
  const run = () => start(t, { env, fetcher, memory: Promise.resolve(null) });
  const first = await run();
  await first.send('POST', '/debriefs', visit);
  f.executions.set('exec-1', completed({ Debrief: {
    instructions: {subjective:'Confirmed plan.'}, doctor_confirmed:{objective:'Yes'}
  }}));
  const waiting = (await first.send('GET', '/debriefs/b1')).data;
  assert.equal(waiting.status, 'saving');
  assert.equal(waiting.instructions, undefined);
  offline = false;
  const next = await run();
  assert.equal((await next.send('POST', '/debriefs', visit)).data.status, 'queued');
  assert.equal((await next.send('POST', '/debriefs', {...visit,patientId:'someone-else'})).status,409);
  const done = (await next.send('GET', '/debriefs/b1')).data;
  assert.equal(done.status, 'complete');
  assert.equal(done.instructions, 'Confirmed plan.');
  assert.equal(writes.length,2);
  assert.deepEqual(writes[0],writes[1]);
  assert.equal(f.calls.filter(c => c.url === BOLNA + '/call').length, 1);
});

test('unknown doctor dial outcome and voicemail never send instructions or redial', async t => {
  const f = fakes();
  const m = withMemory(f);
  const {send} = await start(t, {env:debriefEnv,fetcher:m.fetcher,memory:Promise.resolve(null)});
  f.state.unreachable = true;
  assert.equal((await send('POST','/debriefs',visit)).data.error,'debrief_status_unknown');
  f.state.unreachable = false;
  assert.equal((await send('POST','/debriefs',visit)).data.error,'debrief_status_unknown');
  assert.equal((await send('GET','/debriefs/b1')).data.status,'failed');
  await send('POST','/debriefs',{...visit,bookingId:'b2'});
  f.executions.set('exec-2',{status:'completed',answered_by_voice_mail:true});
  const result=(await send('GET','/debriefs/b2')).data;
  assert.equal(result.status,'failed');
  assert.equal(result.instructions,undefined);
  assert.equal(m.posts.length,0);
  assert.equal(f.calls.filter(c=>c.url===BOLNA+'/call').length,2);
});

test('confirmed Telegram summary briefs the doctor once, and the call-end brief waits for it', async (t) => {
  const f = fakes();
  const { send, tick } = await start(t, { env: liveEnv, fetcher: f.fetcher });
  await send('POST', '/intakes', { ...intake, channel: 'telegram' });
  Object.assign(f.executions.get('exec-1'), completed({ Intake: {
    summary: { subjective: 'Right knee pain since Saturday.' }, 'possible emergency': { objective: 'No' } } }));
  assert.equal((await send('GET', '/intakes/i1')).data.status, 'complete');
  await new Promise(res => setImmediate(res));
  assert.equal(briefingCalls(f).length, 0, 'no brief before the patient confirms');
  const body = { intakeId: 'i1', patientId: 'tg-0123456789abcdef', summary: 'Left knee pain since Saturday.', unknowns: ['Medicines'], language: 'kn', patientName: 'Asha' };
  const r = await send('POST', '/handoffs', body);
  assert.equal(r.status, 202);
  assert.deepEqual(r.data, { bookingId: 'intake-i1', status: 'queued', mode: 'live' });
  await send('POST', '/handoffs', body);
  const calls = briefingCalls(f);
  assert.equal(calls.length, 1, 'send once per intake');
  assert.equal(calls[0].body.recipient_phone_number, '+912222222222');
  assert.equal(calls[0].body.user_data.brief, 'Patient Asha confirmed this summary: Left knee pain since Saturday. Still unknown: Medicines. No visit is booked yet. Patient prefers Kannada.');
  tick(20000);
  assert.equal((await send('GET', '/briefings/intake-i1')).data.status, 'pending');
});

test('CALL_ONLY_TO blocks calls to any other number', async (t) => {
  const f = fakes();
  const { send } = await start(t, { env: { ...liveEnv, CALL_ONLY_TO: '+911111111111' }, fetcher: f.fetcher });
  const r = await send('POST', '/handoffs', { intakeId: 'i9', summary: 'Knee pain.' });
  assert.equal(r.status, 502);
  assert.equal(r.data.error, 'number_not_in_CALL_ONLY_TO');
  assert.equal(f.calls.filter(c => c.url === BOLNA + '/call').length, 0);
  assert.equal((await send('POST', '/intakes', intake)).status, 202, 'the allowed patient number still works');
});

test('FOLLOWUP_DAY_MINUTES shortens the follow-up for demos', async (t) => {
  const posted = [];
  const fetcher = async (url, options = {}) => {
    posted.push({ url, body: JSON.parse(options.body) });
    return json(200, { id: 'job-1', dueAt: JSON.parse(options.body).dueAt });
  };
  const { send } = await start(t, { env: { FOLLOWUP_DAY_MINUTES: '2', MEMORY_URL: 'http://memory.test', DOCTOR_MEMORY_TOKEN: 'd' }, fetcher });
  await send('POST', '/debriefs', { bookingId: 'visit-i1', intakeId: 'i1', patientId: 'tg-0123456789abcdef', language: 'en', brief: 'Visit notes.' });
  await new Promise(r => setTimeout(r, 30));
  const d = (await send('GET', '/debriefs/visit-i1')).data;
  assert.equal(d.status, 'complete');
  assert.equal(d.followup.status, 'scheduled');
  assert.equal(posted[0].url, 'http://memory.test/v1/followups');
  assert.equal(Date.parse(posted[0].body.dueAt), 1_000_000 + 3 * 2 * 60000, '3 days x 2 minutes');
});

test('concurrent identical intake submissions place one call, and competing patient scope is rejected',async t=>{
  const f=fakes();
  let release;const blocked=new Promise(resolve=>{release=resolve});
  const memory=Promise.resolve({forPatient:()=>({update:()=>blocked})});
  const {send}=await start(t,{env:liveEnv,fetcher:f.fetcher,memory});
  const payload={...intake,patientId:'demo-a'};
  const first=send('POST','/intakes',payload);
  await new Promise(resolve=>setTimeout(resolve,10));
  const second=send('POST','/intakes',payload);
  const foreign=await send('POST','/intakes',{...payload,patientId:'demo-b'});
  assert.equal(foreign.status,409);release();
  assert.equal((await first).status,202);assert.equal((await second).status,202);
  assert.equal(f.calls.filter(c=>c.url===BOLNA+'/call').length,1);
});

test('an uncertain provider response does not re-dial on retry or after journal restart',async t=>{
  const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'medimitra-intake-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const env={...liveEnv,VOICE_INTAKE_STATE_FILE:path.join(dir,'intakes.json')};
  const f=fakes();f.state.unreachable=true;
  const first=await start(t,{env,fetcher:f.fetcher});
  assert.deepEqual((await first.send('POST','/intakes',intake)).data,{error:'call_status_unknown'});
  f.state.unreachable=false;
  const restarted=await start(t,{env,fetcher:f.fetcher});
  assert.deepEqual((await restarted.send('POST','/intakes',intake)).data,{error:'call_status_unknown'});
  assert.equal(f.calls.filter(c=>c.url===BOLNA+'/call').length,1);
});

test('pending call and hashed memory session survive service restart; summary retry is durable',async t=>{
  const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'medimitra-intake-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const file=path.join(dir,'intakes.json');const env={...liveEnv,VOICE_MEMORY:'1',VOICE_INTAKE_STATE_FILE:file};
  const f=fakes();let failSummary=true;const saved=[];
  const scoped={profile:async()=>({sections:{}}),search:async()=>({entries:[],assessment:'no_match'}),update:async(id,text,key)=>{if(key.startsWith('call-')&&failSummary)throw Error('temporary');saved.push({id,key,text});return {}}};
  const memory=Promise.resolve({forPatient:()=>scoped});
  const first=await start(t,{env,fetcher:f.fetcher,memory});
  assert.equal((await first.send('POST','/intakes',{...intake,patientId:'demo-a',channel:'telegram'})).status,202);
  const call=f.calls.find(c=>c.url===BOLNA+'/call');const token=call.body.user_data.memory_session;
  assert.ok(token);assert.equal(fs.readFileSync(file,'utf8').includes(token),false);
  const restarted=await start(t,{env,fetcher:f.fetcher,memory});
  assert.equal((await restarted.send('POST','/tools/search-memory',{intake_id:'i1',memory_session:token,query:'knee'})).status,200);
  assert.equal((await restarted.send('POST','/tools/search-memory',{intake_id:'i1',memory_session:'wrong',query:'knee'})).status,401);
  Object.assign(f.executions.get('exec-1'),{status:'completed',summary:'Patient reports knee pain.'});
  assert.equal((await restarted.send('GET','/intakes/i1')).data.status,'complete');
  assert.equal(JSON.parse(fs.readFileSync(file)).records[0].summaryPending,true);
  failSummary=false;
  const afterFailure=await start(t,{env,fetcher:f.fetcher,memory});
  assert.equal((await afterFailure.send('GET','/intakes/i1')).data.status,'complete');
  assert.equal(saved.filter(x=>x.key.startsWith('call-')).length,1);
  assert.equal(JSON.parse(fs.readFileSync(file)).records[0].summaryPending,false);
  assert.equal(f.calls.filter(c=>c.url===BOLNA+'/call').length,1);
});
