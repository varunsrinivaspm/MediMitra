const stopWords = new Set([
  'a', 'an', 'the', 'and', 'or', 'was', 'were', 'what', 'when', 'did', 'do',
  'my', 'me', 'i', 'is', 'are', 'of', 'to', 'in', 'for', 'it', 'that', 'this',
  'patient', 'reports', 'reported', 'report', 'said', 'please', 'tell', 'know',
  'earlier', 'previous', 'previously', 'current', 'currently', 'latest', 'now',
]);

const generalTerms = new Set(['dose','doses','dosage','corrected','correction','corrections','med','meds','medication','medications','mg','milligram','milligrams','allergy','allergies','condition','conditions','symptom','symptoms','appointment','appointments','visit','visits','doctor','follow','up','followup','date','time','day','change','changed','history','record','recorded','taking','take','effective']);

function words(value) {
  return (value.normalize('NFKC').replace(/([a-z])([A-Z])/g, '$1 $2')
    .toLowerCase().match(/\p{L}[\p{L}\p{M}]*|\p{N}+/gu) || [])
    .filter(word => !stopWords.has(word));
}

// Rank exact terms using document frequency, with a modest phrase bonus.
// Current reports take precedence for explicit current-state questions.
export function rankEntries(rows, query, limit) {
  const queryTokens = [...new Set(words(query))];
  if (!queryTokens.length) return {rows:[], assessment:'clarification_needed', unmatchedTerms:[]};
  const correctionRequested = /\b(?:corrected|corrections?)\b/i.test(query);
  const explicitCurrent = correctionRequested || /\b(current(?:ly)?|latest|now|present|today)\b/i.test(query);
  const explicitHistory = /\b(previous(?:ly)?|earlier|used to|before|histor(?:y|ical)|old|changed)\b/i.test(query);
  const queryDates = query.match(/\b\d{4}-\d{2}-\d{2}\b/g) || [];
  const months = ['january','february','march','april','may','june','july','august','september','october','november','december'];
  const adjacentPairs = queryTokens.slice(0,-1).map((word,index)=>[word,queryTokens[index+1]]);
  const frequencies = new Map(queryTokens.map(word => [word, 0]));
  const candidates = rows.map(row => {
    const tokens = words(row.body);
    const dateTerms=queryDates.length ? [...words(row.recordedOn||row.created_at),...words(row.effective_on||'')] : [];
    const matches = new Set([...tokens,...dateTerms]);
    if(/\b\d+(?:\.\d+)?\s*(?:mg|milligrams?)\b/i.test(row.body)) {
      for(const term of ['dose','doses','dosage'])matches.add(term);
    }
    if(row.fact_key?.startsWith('medication-dose:')) {
      const name=words(row.fact_key.slice('medication-dose:'.length));
      for(const token of ['dose','doses',...name,name.join('')])matches.add(token);
    }
    if(row.supersedes)for(const token of ['corrected','correction','corrections'])matches.add(token);
    for (const date of (row.body+' '+(row.effective_on||'')).matchAll(/\b\d{4}-(0[1-9]|1[0-2])-\d{2}\b/g)) matches.add(months[Number(date[1])-1]);
    for (const token of queryTokens) {
      if (matches.has(token)) frequencies.set(token, frequencies.get(token) + 1);
    }
    return {row, tokens, matches};
  });
  const weights = new Map(queryTokens.map(word => [word, 1 + Math.log((rows.length + 1) / (frequencies.get(word) + 1))]));
  const ranked = candidates.map(({row, tokens, matches}) => {
    let score = queryTokens.reduce((sum, word) => sum + (matches.has(word) ? weights.get(word) : 0), 0);
    const phrase = tokens.join(' ');
    for (const [first,second] of adjacentPairs) {
      if ((' '+phrase+' ').includes(' '+first+' '+second+' ')) score += 0.35*(weights.get(first)+weights.get(second));
    }
    if (queryDates.some(date => row.effective_on===date)) score *= 1.7;
    else if (queryDates.some(date => row.body.includes(date) || row.recordedOn === date)) score *= 1.5;
    if (row.superseded && explicitCurrent && !explicitHistory) score *= 0.25;
    if (row.superseded && explicitHistory && !explicitCurrent) score *= 1.15;
    return {row, score, matches};
  }).filter(({score}) => score > 0)
    .sort((a,b) => b.score-a.score || a.row.superseded-b.row.superseded || b.row.seq-a.row.seq)
  const unmatchedTerms = queryTokens.filter(word => frequencies.get(word) === 0);
  const anchors = queryTokens.filter(word => !generalTerms.has(word) && !/^\d+$/.test(word));
  // A generic hit such as "dose" is insufficient evidence for an unknown medicine.
  if (!ranked.length || (anchors.length && anchors.every(word => !frequencies.get(word)))) {
    return {rows:[], assessment:'no_match', unmatchedTerms};
  }
  const hasCompleteAnchorMatch = ranked.some(item => anchors.every(word => item.matches.has(word))
    && (!correctionRequested || Boolean(item.row.supersedes)));
  const activeCandidates = ranked.filter(({row}) => !row.superseded);
  const ambiguous = !anchors.length && activeCandidates.length > 1;
  const assessment = ambiguous ? 'clarification_needed'
    : !hasCompleteAnchorMatch ? 'partial_match' : 'match';
  return {rows:ranked.slice(0,limit).map(({row})=>row), assessment, unmatchedTerms};
}
