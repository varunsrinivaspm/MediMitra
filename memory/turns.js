import {createHash} from 'node:crypto'
import {patientAllowed, MemoryError} from './store.js'

const fail = (status,code) => {throw new MemoryError(status,code)}
const validId = value => typeof value==='string' && /^[\w-]{1,100}$/.test(value)
const validTurnId = value => validId(value) || (Number.isSafeInteger(value)&&value>=0)
const digest = value => createHash('sha256').update(value).digest('hex')

// Raw transcript snapshots and extraction candidates are deliberately outside
// the active patient-report table. Neither becomes confirmed chart evidence
// as a side effect of transcription or inference.
export function createTurnStore(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS voice_turn_snapshots(
    patient_id TEXT NOT NULL, encounter_id TEXT NOT NULL, sequence INTEGER NOT NULL,
    transcript TEXT NOT NULL, fingerprint TEXT NOT NULL, captured_at TEXT NOT NULL,
    candidates TEXT, candidate_sequence INTEGER,
    PRIMARY KEY(patient_id, encounter_id)
  )`)
  function scope(actor,patientId,encounterId) {
    if(actor?.role!=='voice'||!patientAllowed(actor,patientId))fail(403,'patient_forbidden')
    if(!validId(encounterId))fail(400,'invalid_encounter')
  }
  function snapshot(actor,input={}) {
    const {patientId,encounterId,sequence,turns}=input
    scope(actor,patientId,encounterId)
    if(!Number.isSafeInteger(sequence)||sequence<1||!Array.isArray(turns)||turns.length>100)fail(400,'invalid_transcript')
    const normalized=turns.map(turn=>{
      if(!turn||!validTurnId(turn.id)||!['user','assistant'].includes(turn.role)||typeof turn.text!=='string'||!turn.text.trim()||turn.text.length>1000||turn.interim===true)fail(400,'invalid_turn')
      return {id:String(turn.id),role:turn.role,text:turn.text.trim(),interrupted:turn.interrupted===true}
    })
    if(new Set(normalized.map(turn=>turn.id)).size!==normalized.length)fail(400,'duplicate_turn')
    const transcript=JSON.stringify(normalized)
    if(Buffer.byteLength(transcript)>28000)fail(413,'transcript_too_large')
    const fingerprint=digest(transcript)
    db.exec('BEGIN IMMEDIATE')
    try {
      const prior=db.prepare('SELECT sequence,fingerprint FROM voice_turn_snapshots WHERE patient_id=? AND encounter_id=?').get(patientId,encounterId)
      if(prior&&sequence<=prior.sequence){
        if(sequence===prior.sequence&&prior.fingerprint!==fingerprint)fail(409,'snapshot_conflict')
        db.exec('COMMIT');return {sequence:prior.sequence,accepted:false}
      }
      db.prepare(`INSERT INTO voice_turn_snapshots(patient_id,encounter_id,sequence,transcript,fingerprint,captured_at)
        VALUES(?,?,?,?,?,?) ON CONFLICT(patient_id,encounter_id) DO UPDATE SET sequence=excluded.sequence,
        transcript=excluded.transcript,fingerprint=excluded.fingerprint,captured_at=excluded.captured_at,
        candidates=NULL,candidate_sequence=NULL`).run(patientId,encounterId,sequence,transcript,fingerprint,new Date().toISOString())
      db.exec('COMMIT');return {sequence,accepted:true}
    } catch(e){db.exec('ROLLBACK');throw e}
  }
  function read(actor,{patientId,encounterId}={}) {
    scope(actor,patientId,encounterId)
    const row=db.prepare('SELECT * FROM voice_turn_snapshots WHERE patient_id=? AND encounter_id=?').get(patientId,encounterId)
    if(!row)fail(404,'transcript_missing')
    return {sequence:row.sequence,turns:JSON.parse(row.transcript),capturedAt:row.captured_at,candidates:row.candidates?JSON.parse(row.candidates):[],candidateSequence:row.candidate_sequence}
  }
  function candidates(actor,{patientId,encounterId,sequence,facts}={}) {
    scope(actor,patientId,encounterId)
    if(!Number.isSafeInteger(sequence)||!Array.isArray(facts)||facts.length>20)fail(400,'invalid_candidates')
    db.exec('BEGIN IMMEDIATE')
    try {
      const record=read(actor,{patientId,encounterId})
      if(record.sequence!==sequence){db.exec('COMMIT');return {accepted:false,sequence:record.sequence}}
      const factsWithEvidence=facts.map(fact=>{
        if(!fact||!validTurnId(fact.turnId)||typeof fact.text!=='string'||!fact.text.trim()||fact.text.length>500||typeof fact.quote!=='string'||!fact.quote.trim()||fact.quote.length>1000)fail(400,'invalid_candidate')
        const turn=record.turns.find(turn=>turn.id===String(fact.turnId)&&turn.role==='user')
        if(!turn||!turn.text.toLowerCase().includes(fact.quote.trim().toLowerCase()))fail(400,'candidate_evidence_missing')
        return {text:fact.text.trim(),turnId:turn.id,quote:fact.quote.trim(),status:'unverified'}
      })
      db.prepare('UPDATE voice_turn_snapshots SET candidates=?,candidate_sequence=? WHERE patient_id=? AND encounter_id=?').run(JSON.stringify(factsWithEvidence),sequence,patientId,encounterId)
      db.exec('COMMIT');return {accepted:true,sequence,count:factsWithEvidence.length}
    } catch(e){db.exec('ROLLBACK');throw e}
  }
  return {snapshot,read,candidates}
}
