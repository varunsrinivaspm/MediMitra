import {mkdirSync, readdirSync, readFileSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';

// A portable source format for the experiment: editable Markdown with JSON
// metadata on one frontmatter line. Search indexes are derived artifacts.
export function authorizedNotes(notes, scopes) {
  const allowed=notes.filter(note=>scopes.includes(note.scope));
  const ids=new Set(allowed.map(note=>note.id));
  return allowed.map(note=>({...note,links:note.links.filter(id=>ids.has(id)),supersedes:ids.has(note.supersedes)?note.supersedes:null}));
}

export function exportVault(directory, notes) {
  mkdirSync(directory,{recursive:true});
  for(const note of notes){
    if(!/^[a-z0-9-]+$/.test(note.id))throw Error('Invalid note ID');
    const {text,...metadata}=note;
    writeFileSync(join(directory,note.id+'.md'),'---\n'+JSON.stringify(metadata)+'\n---\n'+text+'\n',{flag:'wx'});
  }
}

export function readVault(directory) {
  return readdirSync(directory).filter(name=>name.endsWith('.md')).map(name=>{
    const content=readFileSync(join(directory,name),'utf8');
    const [start,metadata,end,...lines]=content.split('\n');
    if(start!=='---'||end!=='---')throw Error('Invalid metadata');
    return {...JSON.parse(metadata),text:lines.join('\n').trimEnd()};
  });
}
