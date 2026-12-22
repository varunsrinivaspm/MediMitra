export function memoryClient({url=process.env.MEMORY_URL,token=process.env.MEMORY_TOKEN,patientId=process.env.MEMORY_PATIENT_ID}={}) {
  if(!url || !token || !patientId) throw Error('Memory client requires URL, token and patient ID')
  async function call(path,data,bearer=token) {
    const response=await fetch(url+path,{method:'POST',headers:{'Content-Type':'application/json',Authorization:'Bearer '+bearer},
      body:JSON.stringify({...data,patientId}),signal:AbortSignal.timeout(5000),redirect:'error'})
    if(!response.ok) {
      const error=new Error('Memory service unavailable or access denied');error.status=response.status;
      const result=await response.json().catch(()=>null);error.code=result?.error;throw error;
    }
    return response.json()
  }
  return {setLanguage:language=>call('/v1/patient-language',{language}),forPatient:id=>memoryClient({url,token,patientId:id}),context:()=>call('/v1/context',{}),
    captureTurns:(encounterId,sequence,turns)=>call('/v1/voice-turns',{encounterId,sequence,turns}),
    readTurns:encounterId=>call('/v1/voice-turns/read',{encounterId}),
    saveCandidates:(encounterId,sequence,facts)=>call('/v1/voice-turns/candidates',{encounterId,sequence,facts}),
    reaffirmations:entryId=>call('/v1/fact-reaffirmations',{entryId}),
    profile:()=>call('/v1/profile',{}),revision:()=>call('/v1/revision',{}),related:(query,limit=5)=>call('/v1/related',{query,limit}),search:(query,limit=15)=>call('/v1/search',{query,limit}),
    correct:(encounterId,text,requestKey,supersedes,provenance={})=>call('/v1/corrections',{...provenance,encounterId,text,requestKey,supersedes,kind:'patient_report'}),
    update:(encounterId,text,requestKey,provenance={})=>call('/v1/updates',{...provenance,encounterId,text,requestKey}),
    doctorContext:(doctorToken,options={})=>call('/v1/doctor-context',options,doctorToken),
    doctorNote:(encounterId,text,requestKey,doctorToken)=>call('/v1/doctor-notes',{encounterId,text,requestKey},doctorToken)}
}
