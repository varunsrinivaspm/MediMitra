import test from 'node:test'
import assert from 'node:assert/strict'
import {openStore} from './store.js'

test('final transcript snapshots retain evidence separately and reject stale or unauthorized candidates',()=>{
  const store=openStore(':memory:')
  const voice={id:'v',role:'voice',patients:['p']},other={id:'other',role:'voice',patients:['p2']}
  const fields={patientId:'p',encounterId:'call-1'}
  const first=[{id:'1',role:'user',text:'I take Example Med 10 mg.'},{id:'2',role:'assistant',text:'Would you like to confirm?'}]
  try {
    assert.equal(store.turns.snapshot(voice,{...fields,sequence:1,turns:first}).accepted,true)
    assert.equal(store.turns.snapshot(voice,{...fields,sequence:1,turns:first}).accepted,false)
    assert.throws(()=>store.turns.snapshot(voice,{...fields,sequence:1,turns:[]}),e=>e.code==='snapshot_conflict')
    assert.throws(()=>store.turns.snapshot(voice,{...fields,sequence:2,turns:[{role:'user',text:'Missing identity'}]}),e=>e.code==='invalid_turn')
    assert.throws(()=>store.turns.read(other,fields),e=>e.code==='patient_forbidden')
    assert.throws(()=>store.turns.candidates(voice,{...fields,sequence:1,facts:[{text:'Confirmed',turnId:'2',quote:'confirm'}]}),e=>e.code==='candidate_evidence_missing')
    assert.equal(store.turns.candidates(voice,{...fields,sequence:1,facts:[{text:'Patient reports 10 mg',turnId:'1',quote:'Example Med 10 mg'}]}).count,1)
    assert.equal(store.turns.read(voice,fields).candidates[0].status,'unverified')
    assert.equal(store.context(voice,{patientId:'p'}).entries.length,0)
    assert.equal(store.turns.snapshot(voice,{...fields,sequence:2,turns:[...first,{id:'3',role:'user',text:'Actually, 20 mg.'}]}).accepted,true)
    assert.equal(store.turns.candidates(voice,{...fields,sequence:1,facts:[]}).accepted,false)
    assert.deepEqual(store.turns.read(voice,fields).candidates,[])
  } finally{store.close()}
})
