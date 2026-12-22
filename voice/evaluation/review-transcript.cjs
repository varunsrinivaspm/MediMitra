'use strict';

// Surface possible intermediate false absence claims even when final recall
// succeeds. This is a deliberately narrow heuristic for synthetic known-answer
// clips, and flagged statements still require review in context.
const knownRecallClips = new Set(['lookup', 'recall', 'stairs', 'preference', 'multi-recall']);
const denial = /(?:could not|couldn't|cannot|can't|unable to)\s+(?:find|locate|retrieve)|(?:no|without)\s+(?:record|corrected dose|memory|information|patient-reported statement|matching report)|(?:don't|do not)\s+have\s+(?:a|any|the)?\s*(?:record|memory|information)/i;

function reviewKnownRecall(clip, lines) {
  if (!knownRecallClips.has(clip)) return [];
  const warnings=lines.filter(line => line.role === 'assistant' && denial.test(line.text))
    .map(line => ({reason:'possible_false_absence',text:line.text}));
  if(clip==='preference'&&!lines.some(line=>line.role==='user'&&/\b(?:ring|call)\s+me\b/i.test(line.text)))
    warnings.push({reason:'incomplete_caller_transcript',text:'The complete callback-preference question was not transcribed before the matching answer.'});
  return warnings;
}

module.exports = {reviewKnownRecall};
