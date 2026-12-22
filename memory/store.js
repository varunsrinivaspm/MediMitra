import { DatabaseSync } from 'node:sqlite'
import { chmodSync } from 'node:fs'
import { randomUUID, createHash } from 'node:crypto'
import dates from './dates.cjs'
import { rankEntries } from './retrieval.js'
import { createTurnStore } from './turns.js'
import { createSemanticStore } from './semantic-store.js'

const id = x => typeof x === 'string' && /^[a-zA-Z0-9_-]{1,100}$/.test(x)
export const patientAllowed = (actor,patientId) => !!actor && id(patientId) &&
  (actor.patients?.includes(patientId) || (actor.syntheticChannels===true && /^(web-[a-z0-9]{10,32}|tg-[a-f0-9]{16})$/.test(patientId)))
const text = x => typeof x === 'string' && x.trim().length > 0 && x.length <= 4000
export class MemoryError extends Error {
  constructor(status, code) { super(code); this.status = status; this.code = code }
}
const fail = (status, code) => { throw new MemoryError(status, code) }

export function openStore(path) {
  const db = new DatabaseSync(path)
  if(path!==':memory:') chmodSync(path,0o600)
  db.exec(`
    PRAGMA journal_mode=WAL;
    PRAGMA busy_timeout=5000;
    CREATE TABLE IF NOT EXISTS entries (
      seq INTEGER PRIMARY KEY AUTOINCREMENT, entry_id TEXT UNIQUE NOT NULL,
      patient_id TEXT NOT NULL, encounter_id TEXT, kind TEXT NOT NULL,
      source TEXT NOT NULL, author TEXT NOT NULL, body TEXT NOT NULL,
      created_at TEXT NOT NULL, supersedes TEXT, request_key TEXT NOT NULL,
      fingerprint TEXT NOT NULL, UNIQUE(patient_id, author, request_key)
    );
    CREATE INDEX IF NOT EXISTS patient_entries ON entries(patient_id, seq);
    CREATE INDEX IF NOT EXISTS entry_corrections ON entries(supersedes);
  `)
  // Add structured provenance without breaking pre-existing SQLite files.
  db.exec('BEGIN IMMEDIATE')
  try {
  const columns=new Set(db.prepare('PRAGMA table_info(entries)').all().map(column=>column.name))
  for(const column of ['fact_key','fact_value','effective_on']) {
    if(!columns.has(column))db.exec(`ALTER TABLE entries ADD COLUMN ${column} TEXT`)
  }
  db.exec(`CREATE INDEX IF NOT EXISTS entry_fact_identity ON entries(patient_id,encounter_id,fact_key);
    CREATE INDEX IF NOT EXISTS entry_patient_fact ON entries(patient_id,fact_key);
    CREATE TABLE IF NOT EXISTS entry_request_aliases(
      patient_id TEXT NOT NULL, author TEXT NOT NULL, request_key TEXT NOT NULL,
      fingerprint TEXT NOT NULL, entry_id TEXT NOT NULL, encounter_id TEXT, body TEXT, reaffirmed_at TEXT,
      PRIMARY KEY(patient_id,author,request_key)
    )`)
  const aliasColumns=new Set(db.prepare('PRAGMA table_info(entry_request_aliases)').all().map(column=>column.name))
  for(const column of ['encounter_id','body','reaffirmed_at']) {
    if(!aliasColumns.has(column))db.exec(`ALTER TABLE entry_request_aliases ADD COLUMN ${column} TEXT`)
  }
  db.exec('CREATE INDEX IF NOT EXISTS entry_aliases_by_entry ON entry_request_aliases(entry_id); COMMIT')
  } catch(error) {db.exec('ROLLBACK');db.close();throw error}
  const unpack = r => ({entryId:r.entry_id, patientId:r.patient_id, encounterId:r.encounter_id,
    kind:r.kind, source:r.source, createdAt:r.created_at, recordedOn:dates.patientDate(r.created_at), text:r.body, supersedes:r.supersedes,
    ...(r.fact_key ? {factKey:r.fact_key,factValue:r.fact_value} : {}),
    ...(r.effective_on ? {effectiveOn:r.effective_on} : {})})
  function scope(actor, patientId) {
    if (!patientAllowed(actor,patientId)) fail(403,'patient_forbidden')
  }
  function append(actor, input) {
    const {patientId, encounterId = null, text:body, requestKey, kind = 'patient_report', supersedes = null, factKey = null, factValue = null, effectiveOn = null} = input ?? {}
    scope(actor, patientId)
    if (!text(body) || !id(requestKey) || (encounterId !== null && !id(encounterId)) ||
      (supersedes !== null && !id(supersedes))) fail(400,'invalid_input')
    if (kind !== 'patient_report' && kind !== 'doctor_note') fail(400,'invalid_kind')
    if (kind === 'doctor_note' ? actor.role !== 'doctor' : !['telegram','voice','intake'].includes(actor.role))
      fail(403,'write_forbidden')
    if (supersedes && actor.role !== 'doctor' && actor.role !== 'intake' && !(actor.role === 'voice' && kind === 'patient_report')) fail(403,'correction_forbidden')
    if ((factKey!==null || factValue!==null) && (kind!=='patient_report' || !encounterId || typeof factKey!=='string' || !/^[a-z0-9][a-z0-9:_-]{0,99}$/.test(factKey) || typeof factValue!=='string' || !factValue.trim() || factValue.length>200)) fail(400,'invalid_fact_identity')
    if (effectiveOn!==null && (!/^\d{4}-\d{2}-\d{2}$/.test(effectiveOn) || dates.relativePatientDate(effectiveOn)!==effectiveOn)) fail(400,'invalid_effective_date')
    let value=factValue===null?null:factValue.normalize('NFKC').toLowerCase().trim().replace(/\s+/g,' ')
    if(factKey?.startsWith('medication-dose:'))value=value.replace(/\bmilligrams?\b/g,'mg').replace(/\b(\d+(?:\.\d+)?)\s*mg\b/g,'$1 mg')
    const fingerprintParts=[patientId,encounterId,kind,body.trim(),supersedes]
    if (factKey!==null||effectiveOn!==null)fingerprintParts.push(factKey,value,effectiveOn)
    const fingerprint = createHash('sha256').update(JSON.stringify(fingerprintParts)).digest('hex')
    db.exec('BEGIN IMMEDIATE')
    try {
      const prior = db.prepare('SELECT * FROM entries WHERE patient_id=? AND author=? AND request_key=?').get(patientId,actor.id,requestKey)
      if (prior) {
        if (prior.fingerprint !== fingerprint) fail(409,'idempotency_conflict')
        db.exec('COMMIT'); return unpack(prior)
      }
      const alias=db.prepare('SELECT * FROM entry_request_aliases WHERE patient_id=? AND author=? AND request_key=?').get(patientId,actor.id,requestKey)
      if(alias){
        if(alias.fingerprint!==fingerprint)fail(409,'idempotency_conflict')
        const row=db.prepare('SELECT * FROM entries WHERE patient_id=? AND entry_id=?').get(patientId,alias.entry_id)
        db.exec('COMMIT');return unpack(row)
      }
      let old
      if (supersedes) {
        old = db.prepare('SELECT * FROM entries WHERE patient_id=? AND entry_id=?').get(patientId,supersedes)
        if (!old || old.kind !== kind) fail(404,'entry_missing')
        if (factKey && old.fact_key && old.fact_key!==factKey)fail(409,'fact_identity_mismatch')
      }
      if(factKey){
        const active=db.prepare(`SELECT * FROM entries e WHERE patient_id=? AND fact_key=?
          AND NOT EXISTS (SELECT 1 FROM entries c WHERE c.supersedes=e.entry_id) ORDER BY seq DESC LIMIT 1`).get(patientId,factKey)
        if(active && active.fact_value===value && (active.effective_on===effectiveOn || (!supersedes && effectiveOn===null)) && (!supersedes || active.entry_id===supersedes || active.supersedes===supersedes)){
          db.prepare('INSERT INTO entry_request_aliases(patient_id,author,request_key,fingerprint,entry_id,encounter_id,body,reaffirmed_at) VALUES(?,?,?,?,?,?,?,?)').run(patientId,actor.id,requestKey,fingerprint,active.entry_id,encounterId,body.trim(),new Date().toISOString())
          db.exec('COMMIT');return unpack(active)
        }
        if(active && active.entry_id!==supersedes)fail(409,'correction_required')
      }
      if(supersedes && db.prepare('SELECT 1 FROM entries WHERE supersedes=?').get(supersedes))fail(409,'already_corrected')
      const entryId=randomUUID(), createdAt=new Date().toISOString()
      db.prepare('INSERT INTO entries(entry_id,patient_id,encounter_id,kind,source,author,body,created_at,supersedes,request_key,fingerprint,fact_key,fact_value,effective_on) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
        .run(entryId,patientId,encounterId,kind,actor.role,actor.id,body.trim(),createdAt,supersedes,requestKey,fingerprint,factKey,value,effectiveOn)
      const row=db.prepare('SELECT * FROM entries WHERE entry_id=?').get(entryId)
      db.exec('COMMIT'); return unpack(row)
    } catch (e) { db.exec('ROLLBACK'); throw e }
  }
  function confirmations(actor,{patientId,entryId}={}) {
    scope(actor,patientId)
    if(!id(entryId))fail(400,'invalid_input')
    const entry=db.prepare('SELECT entry_id FROM entries WHERE patient_id=? AND entry_id=?').get(patientId,entryId)
    if(!entry)fail(404,'entry_missing')
    const rows=db.prepare('SELECT encounter_id,body,reaffirmed_at FROM entry_request_aliases WHERE patient_id=? AND entry_id=? ORDER BY reaffirmed_at').all(patientId,entryId)
    return {entryId,reaffirmations:rows.filter(row=>row.reaffirmed_at).map(row=>({encounterId:row.encounter_id,text:row.body,recordedAt:row.reaffirmed_at,recordedOn:dates.patientDate(row.reaffirmed_at)}))}
  }
  function context(actor, {patientId, encounterId, limit = 20, includeSuperseded = false} = {}) {
    scope(actor,patientId)
    if (!Number.isInteger(limit) || limit < 1 || limit > 100 || (encounterId !== undefined && !id(encounterId)) || typeof includeSuperseded!=='boolean') fail(400,'invalid_input')
    if(includeSuperseded && actor.role!=='doctor')fail(403,'doctor_required')
    const activeFilter=includeSuperseded?'':' AND NOT EXISTS (SELECT 1 FROM entries c WHERE c.supersedes=e.entry_id)'
    const encounterFilter=encounterId===undefined?'':' AND encounter_id=?'
    const args=encounterId===undefined?[patientId,limit]:[patientId,encounterId,limit]
    const rows=db.prepare(`SELECT e.*, EXISTS(SELECT 1 FROM entries c WHERE c.supersedes=e.entry_id) AS superseded
      FROM entries e WHERE patient_id=?${encounterFilter}${activeFilter} ORDER BY seq DESC LIMIT ?`).all(...args)
    return {patientId, entries:rows.reverse().map(row=>includeSuperseded?{...unpack(row),superseded:!!row.superseded}:unpack(row))}
  }
  function revision(actor, {patientId} = {}) {
    scope(actor,patientId)
    return {revision:db.prepare('SELECT COALESCE(MAX(seq),0) AS revision FROM entries WHERE patient_id=?').get(patientId).revision}
  }
  function search(actor, {patientId, query, limit = 15} = {}) {
    scope(actor, patientId)
    if (!text(query) || !Number.isInteger(limit) || limit < 1 || limit > 25) fail(400,'invalid_input')
    const rows = db.prepare(`SELECT e.*, EXISTS(SELECT 1 FROM entries c WHERE c.supersedes=e.entry_id) AS superseded
      FROM entries e WHERE patient_id=? ORDER BY seq DESC`).all(patientId)
    const rowsWithDates = (/\b\d{4}-\d{2}-\d{2}\b/.test(query))
      ? rows.map(row => ({...row,recordedOn:dates.patientDate(row.created_at)})) : rows
    const result = rankEntries(rowsWithDates,query,limit)
    const entries = result.rows.map(row => ({...unpack(row), superseded:!!row.superseded}))
    return {patientId, entries, assessment:result.assessment, unmatchedTerms:result.unmatchedTerms, revision:rows[0]?.seq??0}
  }
  function profile(actor, {patientId} = {}) {
    scope(actor,patientId)
    const sections = {allergies:[], medications:[], conditionsAndSymptoms:[], careAndFollowups:[], preferences:[], otherReports:[]}
    const budgets = {allergies:600, medications:1000, conditionsAndSymptoms:700, careAndFollowups:500, preferences:300, otherReports:250}
    const rows = db.prepare(`SELECT * FROM entries e WHERE patient_id=?
      AND NOT EXISTS (SELECT 1 FROM entries c WHERE c.supersedes=e.entry_id) ORDER BY seq DESC`).iterate(patientId)
    for (const row of rows) {
      const body = row.body
      const section = row.kind === 'doctor_note' ? 'careAndFollowups'
        : (row.fact_key?.startsWith('allergy:') || /allerg/i.test(body)) ? 'allergies'
        : (row.fact_key?.startsWith('medication-dose:') || /medic|dose|tablet|prescri|\bmg\b|insulin/i.test(body)) ? 'medications'
        : /prefer|language|contact|call (?:in|after|before)/i.test(body) ? 'preferences'
        : /symptom|diagnos|pain|fever|condition|cough|injur|dizz|diabet|asthma/i.test(body) ? 'conditionsAndSymptoms'
        : 'otherReports'
      if (budgets[section] < 160) continue
      const entry = unpack(row)
      const base = {entryId:entry.entryId, date:entry.createdAt, recordedOn:entry.recordedOn, source:entry.source, ...(entry.effectiveOn?{effectiveOn:entry.effectiveOn}:{}), text:''}
      const overhead = JSON.stringify(base).length + 1
      const available = budgets[section] - overhead
      if (available < 40) continue
      const excerpt = body.length > Math.min(500,available) ? body.slice(0,Math.min(499,available-1))+'…' : body
      const item = {...base,text:excerpt}
      const size = JSON.stringify(item).length + 1
      if (size > budgets[section]) continue
      sections[section].push(item)
      budgets[section] -= size
    }
    return {patientId, sections}
  }
  function doctorHandoffs(actor) {
    if(actor?.role!=='doctor') fail(403,'doctor_required')
    const patients=db.prepare("SELECT DISTINCT patient_id FROM entries WHERE kind='patient_report' AND source='telegram'").all()
    return patients.filter(r=>patientAllowed(actor,r.patient_id)).flatMap(r=>
      context(actor,{patientId:r.patient_id,limit:100}).entries.filter(e=>e.kind==='patient_report' && e.source==='telegram'))
      .sort((a,b)=>b.createdAt.localeCompare(a.createdAt))
  }
  // Patient-confirmed intake summaries across the patients this doctor may
  // see, newest first, one per encounter. Booked or not.
  function recentIntakes(actor, {hours = 72, limit = 30} = {}) {
    if (actor?.role !== 'doctor') fail(403,'doctor_required')
    if (!Number.isFinite(hours) || hours <= 0 || hours > 24*30 || !Number.isInteger(limit) || limit < 1 || limit > 100) fail(400,'invalid_input')
    const since = new Date(Date.now() - hours*3600e3).toISOString()
    const rows = db.prepare(`SELECT * FROM entries e WHERE kind='patient_report' AND source='telegram' AND encounter_id IS NOT NULL
      AND body LIKE 'Patient-confirmed summary: %' AND created_at>=? AND NOT EXISTS (SELECT 1 FROM entries c WHERE c.supersedes=e.entry_id)
      ORDER BY seq DESC LIMIT 500`).all(since)
    const seen = new Set(), out = []
    for (const r of rows) {
      const k = r.patient_id + '\n' + r.encounter_id
      if (seen.has(k) || !patientAllowed(actor, r.patient_id)) continue
      seen.add(k)
      out.push({patientId:r.patient_id, intakeId:r.encounter_id, confirmedAt:r.created_at,
        summary:r.body.slice('Patient-confirmed summary: '.length),
        entries:context(actor,{patientId:r.patient_id, encounterId:r.encounter_id, limit:50}).entries})
      if (out.length >= limit) break
    }
    return {intakes:out}
  }
  return {append, confirmations, context, search, profile, revision, turns:createTurnStore(db), semantic:createSemanticStore(db,{scope,unpack}), doctorHandoffs, recentIntakes, close:()=>db.close()}
}
