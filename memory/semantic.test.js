import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {openStore} from './store.js'
import {createSemanticService} from './semantic-service.js'
import {rankSemantic} from './semantic.js'

const actor={id:'v',role:'voice',patients:['patient-a','patient-b']}
const embed=async texts=>texts.map(text=>/knee|stairs|upstairs/i.test(text)?[1,0]:[0,1])

test('optional local semantic index persists and related candidates remain patient scoped',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'medimitra-semantic-')),file=join(dir,'memory.sqlite')
  let store=openStore(file),service=createSemanticService({store,embed})
  try{
    const entry=store.append(actor,{patientId:'patient-a',text:'Patient reports knee discomfort on stairs.',requestKey:'knee'})
    store.append(actor,{patientId:'patient-b',text:'Other patient reports knee pain on stairs.',requestKey:'other'})
    service.schedule(actor,'patient-a');service.schedule(actor,'patient-b');await service.flush()
    const r=await service.related(actor,{patientId:'patient-a',query:'What happens when I go upstairs?'})
    assert.equal(r.assessment,'candidate_only');assert.equal(r.entries.length,1);assert.equal(r.entries[0].entryId,entry.entryId)
    assert.equal(r.entries[0].similarity,1);assert.deepEqual(r.coverage,{total:1,indexed:1})
    assert.equal(r.entries[0].vector,undefined)
    service.close();store.close();store=openStore(file);service=createSemanticService({store,embed})
    assert.equal((await service.related(actor,{patientId:'patient-a',query:'upstairs'})).entries[0].entryId,entry.entryId)
    await assert.rejects(service.related({...actor,patients:['patient-b']},{patientId:'patient-a',query:'upstairs'}),e=>e.code==='patient_forbidden')
  }finally{service.close();store.close();rmSync(dir,{recursive:true,force:true})}
})

test('semantic ranking prevents direct foreign patient matches',()=>{
  const hits=rankSemantic({patientId:'a',queryVector:[1,0],documents:[{patientId:'b',entryId:'wrong',vector:[1,0]},{patientId:'a',entryId:'right',vector:[0.5,0.5]}]})
  assert.equal(hits.length,1);assert.equal(hits[0].entryId,'right')
})
