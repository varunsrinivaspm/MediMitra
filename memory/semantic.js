const MODEL='nomic-embed-text:v1.5'

// Local experiment only. Clinical callers still use scoped lexical retrieval
// and explicit abstention because a vector match does not establish a fact.
export async function embedTexts(texts,{kind='document',fetcher=fetch,model=MODEL}={}) {
  if(!Array.isArray(texts)||!texts.length||texts.length>32||texts.some(text=>typeof text!=='string'||!text.trim()||text.length>4000))throw Error('Invalid embedding input')
  if(!['query','document'].includes(kind))throw Error('Invalid embedding kind')
  const response=await fetcher('http://127.0.0.1:11434/api/embed',{method:'POST',headers:{'Content-Type':'application/json'},signal:AbortSignal.timeout(30000),body:JSON.stringify({model,input:texts.map(text=>`search_${kind}: ${text}`),truncate:false})})
  if(!response.ok)throw Error(`Local embedding failed (${response.status})`)
  const {embeddings}=await response.json()
  if(!Array.isArray(embeddings)||embeddings.length!==texts.length||embeddings.some(vector=>!Array.isArray(vector)||!vector.length||vector.some(value=>!Number.isFinite(value))))throw Error('Invalid embedding result')
  return embeddings
}

function cosine(a,b) {
  if(a.length!==b.length||!a.length)throw Error('Mismatched embedding dimensions')
  let dot=0,squareA=0,squareB=0
  for(let index=0;index<a.length;index++){dot+=a[index]*b[index];squareA+=a[index]**2;squareB+=b[index]**2}
  return squareA&&squareB?dot/Math.sqrt(squareA*squareB):0
}

export function rankSemantic({patientId,queryVector,documents,limit=15}) {
  if(typeof patientId!=='string'||!patientId||!Array.isArray(queryVector)||!Array.isArray(documents)||!Number.isInteger(limit)||limit<1||limit>25)throw Error('Invalid semantic search')
  return documents.filter(document=>document.patientId===patientId).map(document=>({entryId:document.entryId,score:cosine(queryVector,document.vector)})).sort((a,b)=>b.score-a.score).slice(0,limit)
}
