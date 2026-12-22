'use strict';
const fs=require('node:fs');
const path=require('node:path');
const {randomBytes}=require('node:crypto');

// Persist only lifecycle and patient-scoped context. The credential digest is
// sufficient for validating tools after a restart; the original token stays
// with the active provider session and is never written here.
const fields=['intakeId','patientId','status','mode','startedAt','concern','details','language','channel','callEndedAt','summary','unknowns','corrections','possibleEmergency','visitPurpose','inPersonAppointment','error','executionId','summaryPending','summaryRequestKey','memoryTokenHash','memoryOpenedAt','memoryExpires','booking'];
function intakeJournal(file) {
  function load() {
    if(!file||!fs.existsSync(file))return [];
    const data=JSON.parse(fs.readFileSync(file,'utf8'));
    if(data.version!==1||!Array.isArray(data.records)||data.records.some(record=>!record||typeof record.intakeId!=='string'))throw Error('Invalid intake journal');
    return data.records;
  }
  function save(records) {
    if(!file)return;
    const directory=path.dirname(file);
    fs.mkdirSync(directory,{recursive:true,mode:0o700});
    const temporary=path.join(directory,`.intakes-${randomBytes(8).toString('hex')}.tmp`);
    try{
      const payload={version:1,records:[...records.values()].map(record=>Object.fromEntries(fields.filter(key=>record[key]!==undefined).map(key=>[key,record[key]])))};
      fs.writeFileSync(temporary,JSON.stringify(payload),{mode:0o600,flag:'wx',flush:true});
      fs.renameSync(temporary,file);
    }finally{if(fs.existsSync(temporary))fs.unlinkSync(temporary);}
  }
  return {load,save};
}
module.exports={intakeJournal};
