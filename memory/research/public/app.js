const data=await fetch('/api/evidence').then(r=>r.json());
const byId=new Map(data.notes.map(n=>[n.id,n]));
const $=id=>document.getElementById(id);
const el=(tag,text,cls)=>{const node=document.createElement(tag);if(text!==undefined)node.textContent=text;if(cls)node.className=cls;return node;};
const labels={latest:'Latest notes','markdown-lexical':'Keyword search',semantic:'Semantic search',hybrid:'Hybrid search','semantic+lifecycle':'Semantic + version filter','graph+lifecycle':'Graph + version filter','full-history':'Full history'};
const policies=Object.keys(labels);
const chart=$('chart');
for(const policy of policies){
 const item=data.retrieval.summary[policy],row=el('div',undefined,'bar-row'),track=el('div',undefined,'track'),bar=el('div',undefined,'bar');bar.style.width=(item.allEvidence/item.known*100)+'%';track.append(bar);
 row.append(el('span',labels[policy]),track,el('span',item.allEvidence+'/'+item.known,'metric'),el('span',item.meanContextChars.toLocaleString()+' chars','chars'));chart.append(row);
}
for(const policy of policies){const option=el('option',labels[policy]);option.value=policy;$('policy').append(option);}
$('policy').value='semantic+lifecycle';
let selected;
function renderQuestions(){
 $('questions').replaceChildren();
 const rows=data.questions.filter(q=>q.actor===$('actor').value);
 selected=rows.find(q=>q.id===selected?.id)??rows[0];
 for(const q of rows){const btn=el('button',q.question);btn.type='button';btn.setAttribute('aria-selected',q.id===selected.id);btn.addEventListener('click',()=>{selected=q;renderQuestions();render();});$('questions').append(btn);}
}
function render(){
 const policy=$('policy').value,row=data.retrieval.metrics[policy].find(r=>r.id===selected.id);
 $('category').textContent=selected.kind.replace('-',' ');$('question').textContent=selected.question;
 $('gold').textContent=selected.gold.length?'Expected supporting records: '+selected.gold.join(', '):'Expected outcome: abstain. No authorized evidence supports this question.';
 const stats=$('policyStats');stats.replaceChildren();
 if(row.allEvidence!==null)stats.append(el('span',row.allEvidence?'Complete evidence':'Missing evidence','pill'+(row.allEvidence?'':' warn')));
 else stats.append(el('span',row.candidateCount?'Candidates returned — verify abstention':'No candidates','pill'+(row.candidateCount?' warn':'')));
 stats.append(el('span',row.contextChars+' context characters','pill'),el('span',row.leakage+' unauthorized records','pill'),el('span',row.obsolete?'Stale evidence present':'No flagged stale evidence','pill'+(row.obsolete?' warn':'')));
 const evidence=$('evidence');evidence.replaceChildren();
 const ids=row.ids.slice(0,policy==='full-history'?12:row.ids.length);
 for(const id of ids){const note=byId.get(id),card=el('div',undefined,'record'+(selected.forbidden.includes(id)?' stale':selected.gold.includes(id)?' gold-record':''));card.append(el('div',id+' · '+note.date+' · '+note.scope+(selected.gold.includes(id)?' · required evidence':'')+(selected.forbidden.includes(id)?' · stale or restricted':''),'record-meta'),el('p',note.text));evidence.append(card);}
 if(row.ids.length>ids.length)evidence.append(el('p','Showing '+ids.length+' of '+row.ids.length+' records. The model received all '+row.ids.length+' records.'));
 if(!row.ids.length)evidence.append(el('p','No evidence returned.'));
 const actual=data.answers.results.find(r=>r.id===selected.id&&r.policy===policy),answer=$('answer');answer.replaceChildren();
 if(actual){answer.append(el('strong',actual.pass?'Grounded pass':'Grounded check failed'),el('p',actual.answer||'(No parsed answer)'),el('p','Cited: '+(actual.sources.join(', ')||'none')+' · prompt tokens: '+actual.promptTokens));}
 else answer.append(el('p','No answer trial for this policy and scenario. Retrieval evidence is available above.'));
}
$('actor').addEventListener('change',()=>{renderQuestions();render();});$('policy').addEventListener('change',render);
renderQuestions();render();
for(const row of data.scale.report){const card=el('div');card.append(el('strong',row.p50Ms+' ms'),el('span',row.backgroundRecords.toLocaleString()+' background notes'));$('scale').append(card);}
