'use strict';

// Related embeddings may surface useful candidates for nonclinical English
// paraphrases. Exact clinical details and scripts outside the evaluated set
// require direct evidence instead of automatic semantic fallback.
function canUseRelatedCandidates(query) {
  const exactClinical=/\b(?:medic\w*|doses?|dosage|mg|milligrams?|allerg\w*|prescri\w*|diagnos\w*|treatment|date|yesterday|today)\b|\b\d{4}-\d{2}-\d{2}\b/i.test(query);
  const otherScript=/[^\p{Script=Latin}\p{Script=Common}\p{Script=Inherited}]/u.test(query);
  return !exactClinical&&!otherScript;
}
module.exports={canUseRelatedCandidates};
