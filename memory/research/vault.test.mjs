import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {access,notes} from './fixtures.mjs';
import {authorizedNotes,exportVault,readVault} from './vault.mjs';

test('shared Markdown export removes restricted records and relationship metadata',()=>{
 const dir=mkdtempSync(join(tmpdir(),'memory-vault-'));
 try{
   const expected=authorizedNotes(notes,access.guest);
   exportVault(dir,expected);
   const imported=readVault(dir);
   assert.deepEqual(imported.sort((a,b)=>a.id.localeCompare(b.id)),expected.sort((a,b)=>a.id.localeCompare(b.id)));
   assert.deepEqual(imported.find(n=>n.id==='t11').links,['t12']);
   assert.equal(imported.find(n=>n.id==='t04').supersedes,'t03');
   assert.ok(imported.every(n=>n.scope==='shared'));
 }finally{rmSync(dir,{recursive:true,force:true});}
});

test('source removal requires reprojection; stale derived data still contains deleted evidence',()=>{
 const previous=authorizedNotes(notes,access.owner);
 const updated=notes.filter(n=>n.id!=='p04');
 const rebuilt=authorizedNotes(updated,access.owner);
 assert.ok(previous.some(n=>n.id==='p04'));
 assert.ok(!rebuilt.some(n=>n.id==='p04'));
 assert.deepEqual(rebuilt.find(n=>n.id==='p03').links,[]);
});
