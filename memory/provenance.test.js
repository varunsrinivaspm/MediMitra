import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {DatabaseSync} from 'node:sqlite'
import {createHash} from 'node:crypto'
import {openStore} from './store.js'
import {createMemoryServer,demoCredentials} from './server.js'

const actor={id:'voice',role:'voice',patients:['patient-a','patient-b']}
const base={patientId:'patient-a',encounterId:'call-1',factKey:'medication-dose:example-med',effectiveOn:'2026-12-22'}

test('repeat confirmations preserve a single active report and durable retry aliases across corrections and restarts',()=>{
  const dir=mkdtempSync(join(tmpdir(),'medimitra-facts-'));const file=join(dir,'memory.sqlite')
  let store=openStore(file)
  try {
    const old=store.append(actor,{...base,text:'Example Med 10 mg.',factValue:'10mg',requestKey:'first'})
    const corrected=store.append(actor,{...base,text:'Correction: Example Med 20 mg.',factValue:'20 mg',requestKey:'correction',supersedes:old.entryId})
    const confirm={...base,text:'Patient confirmed twenty milligrams of Example Med.',factValue:'20 milligrams',requestKey:'confirm'}
    const repeated=store.append(actor,confirm)
    assert.equal(repeated.entryId,corrected.entryId)
    assert.equal(repeated.factValue,'20 mg')
    assert.equal(repeated.effectiveOn,'2026-12-22')
    const reaffirmed=store.append(actor,{...base,encounterId:'call-2',effectiveOn:null,text:'Still on 20 mg.',factValue:'20mg',requestKey:'return-confirm'});
    assert.equal(reaffirmed.entryId,corrected.entryId)
    const evidence=store.confirmations(actor,{patientId:base.patientId,entryId:corrected.entryId});
    assert.deepEqual(evidence.reaffirmations.map(item=>item.encounterId),['call-1','call-2'])
    assert.equal(store.search(actor,{patientId:base.patientId,query:'Example Med 2026-12-22'}).entries[0].effectiveOn,'2026-12-22')
    assert.equal(store.context(actor,{patientId:base.patientId}).entries.length,1)
    assert.throws(()=>store.append(actor,{...base,text:'Example Med 30 mg.',factValue:'30 mg',requestKey:'wrong'}),e=>e.code==='correction_required')
    const independent=store.append(actor,{...base,factKey:'medication-dose:example-cedar',factValue:'25 mg',text:'Example Cedar 25 mg.',requestKey:'other'})
    assert.throws(()=>store.append(actor,{...base,factKey:'medication-dose:example-cedar',factValue:'20 mg',text:'Mis-scoped correction',supersedes:corrected.entryId,requestKey:'wrong-key'}),e=>e.code==='fact_identity_mismatch')
    const next=store.append(actor,{...base,text:'Example Med 30 mg.',factValue:'30 mg',requestKey:'next',supersedes:corrected.entryId})
    const cedarCorrection=store.append(actor,{...base,factKey:'medication-dose:example-cedar',text:'Example Cedar 35 mg.',factValue:'35 mg',requestKey:'cedar-correction',supersedes:independent.entryId})
    store.close();store=openStore(file)
    assert.equal(store.append(actor,confirm).entryId,corrected.entryId,'retry returns its original result after later correction')
    assert.throws(()=>store.append(actor,{...confirm,text:'Changed content'}),e=>e.code==='idempotency_conflict')
    assert.deepEqual(store.context(actor,{patientId:base.patientId}).entries.map(e=>e.entryId),[next.entryId,cedarCorrection.entryId])
    const independentPatient=store.append(actor,{...base,patientId:'patient-b',text:'Example Med 20 mg.',factValue:'20 mg',requestKey:'confirm'})
    assert.notEqual(independentPatient.entryId,corrected.entryId)
    assert.equal(store.context(actor,{patientId:'patient-b'}).entries.length,1)
  }finally{store.close();rmSync(dir,{recursive:true,force:true})}
})

test('existing pre-provenance databases preserve prior entries and request fingerprints',()=>{
  const dir=mkdtempSync(join(tmpdir(),'medimitra-legacy-'));const file=join(dir,'memory.sqlite')
  const db=new DatabaseSync(file)
  db.exec(`CREATE TABLE entries(seq INTEGER PRIMARY KEY AUTOINCREMENT, entry_id TEXT UNIQUE NOT NULL,
    patient_id TEXT NOT NULL, encounter_id TEXT, kind TEXT NOT NULL, source TEXT NOT NULL, author TEXT NOT NULL,
    body TEXT NOT NULL, created_at TEXT NOT NULL, supersedes TEXT, request_key TEXT NOT NULL,
    fingerprint TEXT NOT NULL, UNIQUE(patient_id,author,request_key))`)
  const legacy={patientId:'patient-a',encounterId:'call-1',text:'Example Med 10 mg.',requestKey:'legacy'}
  const fingerprint=createHash('sha256').update(JSON.stringify([legacy.patientId,legacy.encounterId,'patient_report',legacy.text,null])).digest('hex')
  db.prepare('INSERT INTO entries(entry_id,patient_id,encounter_id,kind,source,author,body,created_at,request_key,fingerprint) VALUES(?,?,?,?,?,?,?,?,?,?)')
    .run('old-entry',legacy.patientId,legacy.encounterId,'patient_report','voice',actor.id,legacy.text,'2026-12-15T12:00:00Z',legacy.requestKey,fingerprint)
  db.close()
  const store=openStore(file)
  try{
    assert.equal(store.append(actor,legacy).entryId,'old-entry')
    const changed=store.append(actor,{...base,text:'Example Med 20 mg.',factValue:'20 mg',requestKey:'new',supersedes:'old-entry'})
    assert.equal(changed.effectiveOn,'2026-12-22')
    assert.equal(store.context(actor,{patientId:base.patientId}).entries[0].entryId,changed.entryId)
  }finally{store.close();rmSync(dir,{recursive:true,force:true})}
})

test('parallel HTTP confirmations with different wording converge on one report',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'medimitra-parallel-'));const lab=createMemoryServer({path:join(dir,'test.sqlite'),credentials:demoCredentials});
  await new Promise(resolve=>lab.server.listen(0,'127.0.0.1',resolve))
  const url='http://127.0.0.1:'+lab.server.address().port
  const post=async(path,body)=>{const r=await fetch(url+path,{method:'POST',headers:{Authorization:'Bearer demo-voice-token','Content-Type':'application/json'},body:JSON.stringify(body)});return {status:r.status,data:await r.json()}}
  try{
    const payload={...base,patientId:'demo-patient',factValue:'20mg'}
    const [first,second]=await Promise.all([post('/v1/updates',{...payload,text:'Patient reports 20 mg.',requestKey:'one'}),post('/v1/updates',{...payload,text:'Patient confirms 20 milligrams.',requestKey:'two'})])
    assert.equal(first.status,200);assert.equal(second.status,200)
    assert.equal(first.data.entryId,second.data.entryId)
    assert.equal((await post('/v1/context',{patientId:'demo-patient'})).data.entries.length,1)
  }finally{await new Promise(resolve=>lab.server.close(resolve));lab.close();rmSync(dir,{recursive:true,force:true})}
})
