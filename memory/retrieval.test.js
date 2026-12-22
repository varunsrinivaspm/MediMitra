import test from 'node:test'
import assert from 'node:assert/strict'
import {openStore} from './store.js'

const actor = {id:'voice-test', role:'voice', patients:['patient-a','patient-b']}

test('retrieval handles compact medication names, corrections and explicit history without crossing patient scope', () => {
  const store = openStore(':memory:')
  try {
    function save(patientId,text,requestKey,supersedes) {
      return store.append(actor,{patientId,text,requestKey,supersedes})
    }
    const old = save('patient-a','Patient reports ExampleMed 10mg since 2026-12-15.','old')
    save('patient-a','Patient reports weekly follow-up for a different medication.','other')
    save('patient-b','Patient reports ExampleMed 99mg.','private')
    const current = save('patient-a','Patient confirms Example Med dose changed to 20 mg.','correction',old.entryId)
    assert.equal(store.search(actor,{patientId:'patient-a',query:'current dose ExampleMed'}).entries[0].entryId,current.entryId)
    const history=store.search(actor,{patientId:'patient-a',query:'previous 10 mg Example Med'}).entries
    assert.equal(history[0].entryId,old.entryId)
    assert.equal(history[0].superseded,true)
    assert.ok(history.every(e=>!e.text.includes('99mg')))
    assert.deepEqual(store.search(actor,{patientId:'patient-a',query:'What did I report?'}).entries,[])
  } finally {store.close()}
})

test('long histories preserve active older allergy and medication facts in a bounded profile', () => {
  const store = openStore(':memory:')
  try {
    const save = (body, requestKey) => store.append(actor,{patientId:'patient-a',text:body,requestKey})
    const allergy = save('Patient reports a fictional allergy to ExampleAllergen.','allergy')
    const med = save('Patient reports taking ExampleMed 10 mg.','med')
    for(let index=0;index<250;index++) save(`Synthetic symptom report ${index}: intermittent knee pain.`,'symptom-'+index)
    const profile = store.profile(actor,{patientId:'patient-a'})
    assert.ok(profile.sections.allergies.some(e=>e.entryId===allergy.entryId))
    assert.ok(profile.sections.medications.some(e=>e.entryId===med.entryId))
    assert.ok(profile.sections.conditionsAndSymptoms.length>0)
    assert.ok(JSON.stringify(profile.sections).length<=3500)
  } finally {store.close()}
})

test('unknown medication names abstain and underspecified dose queries ask for clarification', () => {
  const store = openStore(':memory:')
  try {
    store.append(actor,{patientId:'patient-a',text:'Patient reports FictionalAmber dose 10 mg.',requestKey:'amber'})
    store.append(actor,{patientId:'patient-a',text:'Patient reports FictionalCedar dose 20 mg.',requestKey:'cedar'})
    const unknown = store.search(actor,{patientId:'patient-a',query:'current dose of UnknownMedicine'})
    assert.equal(unknown.assessment,'no_match')
    assert.deepEqual(unknown.entries,[])
    const vague = store.search(actor,{patientId:'patient-a',query:'current dose'})
    assert.equal(vague.assessment,'clarification_needed')
    assert.equal(vague.entries.length,2)
    const known = store.search(actor,{patientId:'patient-a',query:'current dose of FictionalAmber'})
    assert.equal(known.assessment,'match')
    assert.match(known.entries[0].text,/10 mg/)
  } finally {store.close()}
})

test('Indic combining marks distinguish exact synthetic words in the supported scripts', () => {
  const store = openStore(':memory:')
  try {
    const pairs=[['दवा','दवी'],['மருந்து','மருந்தா'],['మందు','మందా'],['ಔಷಧಿ','ಔಷಧು']]
    for(const [index,[known,unknown]] of pairs.entries()){
      const entry=store.append(actor,{patientId:'patient-a',text:known,requestKey:'indic-'+index})
      assert.equal(store.search(actor,{patientId:'patient-a',query:known}).entries[0].entryId,entry.entryId)
      assert.equal(store.search(actor,{patientId:'patient-a',query:unknown}).assessment,'no_match')
    }
    const structured=store.append(actor,{patientId:'patient-a',encounterId:'indic-intake',text:'उदाहरण दवा बीस मिलीग्राम',requestKey:'indic-dose',factKey:'medication-dose:fictional-med',factValue:'20 mg'})
    assert.ok(store.profile(actor,{patientId:'patient-a'}).sections.medications.some(entry=>entry.entryId===structured.entryId))
  } finally {store.close()}
})

test('structured corrected doses match concatenated ASR medication names and retain correction evidence', () => {
  const store=openStore(':memory:')
  try {
    const old=store.append(actor,{patientId:'patient-a',text:'Patient reported taking Example Med 10 mg.',requestKey:'asr-old'})
    const corrected=store.append(actor,{patientId:'patient-a',encounterId:'asr-call',text:'Patient reported taking Example Med 15 mg.',requestKey:'asr-new',supersedes:old.entryId,factKey:'medication-dose:example-med',factValue:'15 mg'})
    store.append(actor,{patientId:'patient-a',text:'Patient reported taking Example Cedar 25 mg.',requestKey:'asr-other'})
    const result=store.search(actor,{patientId:'patient-a',query:'what are my corrected doses of examplemed and'})
    assert.equal(result.assessment,'match')
    assert.equal(result.entries[0].entryId,corrected.entryId)
    assert.equal(result.entries[0].supersedes,old.entryId)
    const uncorrected=store.search(actor,{patientId:'patient-a',query:'corrected dose Example Cedar'})
    assert.notEqual(uncorrected.assessment,'match')
  } finally {store.close()}
})


test('generic dose query includes older unstructured dose reports and asks clarification',()=>{
  const store=openStore(':memory:');
  try{
    const save=(text,key,extra={})=>store.append(actor,{patientId:'patient-a',text,requestKey:key,...extra});
    save('Patient reports Fictional Cedar 25 mg.','legacy');
    save('Patient reports Fictional Example Med 20 mg.','structured',{encounterId:'visit',factKey:'medication-dose:example-med',factValue:'20 mg'});
    const result=store.search(actor,{patientId:'patient-a',query:'current dose'});
    assert.equal(result.assessment,'clarification_needed');
    assert.equal(result.entries.length,2);
  }finally{store.close();}
});
