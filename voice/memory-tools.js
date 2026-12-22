'use strict';
const {createHash,timingSafeEqual} = require('node:crypto');
const {relativePatientDate} = require('../memory/dates.cjs');
const {createMemoryPrefetch} = require('./memory-prefetch');
const {canUseRelatedCandidates}=require('./memory-search-policy');
const hash = text => createHash('sha256').update(text).digest('hex');

module.exports = function memoryTools(app, {intakes, memoryFor, now}) {
  const prefetch=createMemoryPrefetch({memoryFor,now});
  function session(body) {
    const record = intakes.get(body?.intake_id);
    if (!record?.patientId || typeof body?.memory_session !== 'string' || !Number.isFinite(record.memoryExpires) || now() >= record.memoryExpires) return null;
    const expected=record.memoryTokenHash||(record.memoryToken?hash(record.memoryToken):'');
    if(!/^[a-f0-9]{64}$/.test(expected))return null;
    return timingSafeEqual(Buffer.from(hash(body.memory_session)),Buffer.from(expected)) ? record : null;
  }
  app.post('/internal/memory/prefetch', (req,res) => {
    const record=session(req.body);
    if(!record) return res.status(401).json({error:'unauthorized'});
    const {query}=req.body;
    if (typeof query!=='string'||!query.trim()||query.length>500) return res.status(400).json({error:'invalid_query'});
    prefetch.prefetch(record,query);
    return res.status(202).json({ok:true});
  });
  app.post('/tools/search-memory', async (req,res) => {
    const record = session(req.body);
    if (!record) return res.status(401).json({error:'unauthorized'});
    const {query} = req.body;
    if (typeof query !== 'string' || !query.trim() || query.length > 500) return res.status(400).json({error:'invalid_query'});
    try {
      const result = await prefetch.search(record,query);
      const response={ok:true,entries:result.entries,assessment:result.assessment,unmatchedTerms:result.unmatchedTerms};
      // Semantic similarity is a candidate generator for paraphrases. Keep
      // exact medication/allergy/date questions on direct evidence only.
      if(canUseRelatedCandidates(query)&&['no_match','partial_match'].includes(result.assessment)){
        const memory=await memoryFor(record.patientId);
        if(typeof memory.related==='function')try{
          const related=await memory.related(query);
          response.relatedAssessment=related.assessment;
          response.relatedCandidates=related.entries;
          record.relatedSearches=(record.relatedSearches||0)+1;
        }catch{} // Ordinary lexical search remains available if local embeddings fail.
      }
      return res.json(response);
    } catch { return res.status(503).json({error:'memory_unavailable'}); }
  });
  app.post('/tools/related-memory', async (req,res) => {
    const record=session(req.body);
    if(!record)return res.status(401).json({error:'unauthorized'});
    const {query}=req.body;
    if(typeof query!=='string'||!query.trim()||query.length>500)return res.status(400).json({error:'invalid_query'});
    try{
      const memory=await memoryFor(record.patientId);
      const result=await memory.related(query);
      record.relatedSearches=(record.relatedSearches||0)+1;
      return res.json({ok:true,assessment:result.assessment,entries:result.entries,coverage:result.coverage});
    }catch{return res.status(503).json({error:'related_memory_unavailable'});}
  });
  app.post('/tools/save-memory', async (req,res) => {
    const record = session(req.body);
    if (!record) return res.status(401).json({error:'unauthorized'});
    const {text,supersedes,effective_date,fact_key,fact_value} = req.body;
    if (typeof text !== 'string' || !text.trim() || text.length > 1000 || (supersedes && (typeof supersedes!=='string'||!/^[\w-]{1,100}$/.test(supersedes)))) return res.status(400).json({error:'invalid_input'});
    // Resolve relative dates on the trusted server. Provider prompts can use a
    // different clock, so their generated absolute date is not authoritative
    // when the fact explicitly says that it is effective as of this call.
    const relative = /\b(?:as of|effective from) (?:this call|today|now)(?: on)?(?:,? \d{4}-\d{2}-\d{2})?/i;
    const requestedDate = relative.test(text) ? 'this_call' : effective_date;
    const effectiveOn = relativePatientDate(requestedDate, record.memoryOpenedAt ?? record.startedAt ?? now());
    if (requestedDate && requestedDate !== 'unknown' && !effectiveOn) return res.status(400).json({error:'invalid_effective_date'});
    const factKey=typeof fact_key==='string'?fact_key.normalize('NFKC').toLowerCase().trim():'',
      factValue=typeof fact_value==='string'?fact_value.normalize('NFKC').trim():'';
    if ((factKey||factValue) && (!/^[a-z0-9][a-z0-9:_-]{0,99}$/.test(factKey)||!factValue||factValue.length>200)) return res.status(400).json({error:'invalid_fact_identity'});
    const provenance={...(factKey?{factKey,factValue}:{}),...(effectiveOn?{effectiveOn}:{})};
    const conflictingDates = text.match(/\b\d{4}-\d{2}-\d{2}\b/g) || [];
    if (factKey.startsWith('medication-dose:') && effectiveOn && !relative.test(text) && conflictingDates.some(date=>date!==effectiveOn)) {
      return res.status(409).json({error:'effective_date_conflict',effectiveOn,action:'Save the current dose in text without dates; retain historical facts in their original entries.'});
    }
    const fact = relative.test(text) ? text.trim().replace(relative,'effective '+effectiveOn+' IST')
      : effectiveOn ? text.trim().replace(/[.\s]+$/,'')+'. Effective date: '+effectiveOn+' (IST).' : text.trim();
    try {
      const memory = await memoryFor(record.patientId);
      const key = 'voice-fact-'+hash(JSON.stringify([record.intakeId,fact,supersedes || null,provenance]));
      const entry = supersedes ? await memory.correct(record.intakeId,fact,key,supersedes,provenance) : await memory.update(record.intakeId,fact,key,provenance);
      prefetch.invalidate(record);
      return res.json({ok:true,entry});
    } catch (error) {
      if(error.status===409 && ['already_corrected','correction_required','fact_identity_mismatch','idempotency_conflict'].includes(error.code)) return res.status(409).json({error:error.code,action:'Search the relevant fact again and confirm the intended correction.'});
      return res.status(503).json({error:'memory_unavailable'});
    }
  });
  return prefetch;
};
