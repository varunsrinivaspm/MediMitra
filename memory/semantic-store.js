// Embeddings are a cache of immutable report text. They remain patient-scoped
// and are never treated as confirmed findings by themselves.
export function createSemanticStore(db,{scope,unpack}) {
  db.exec(`CREATE TABLE IF NOT EXISTS entry_embeddings(
    entry_id TEXT NOT NULL, model TEXT NOT NULL, vector BLOB NOT NULL,
    PRIMARY KEY(entry_id,model)
  )`)
  function pending(actor,patientId,model,limit=24) {
    scope(actor,patientId)
    return db.prepare(`SELECT e.entry_id,e.body FROM entries e LEFT JOIN entry_embeddings v
      ON v.entry_id=e.entry_id AND v.model=? WHERE e.patient_id=? AND v.entry_id IS NULL
      ORDER BY e.seq DESC LIMIT ?`).all(model,patientId,limit)
      .map(row=>({entryId:row.entry_id,text:row.body}))
  }
  function put(actor,patientId,model,documents) {
    scope(actor,patientId)
    db.exec('BEGIN IMMEDIATE')
    try {
      for(const document of documents){
        if(!db.prepare('SELECT 1 FROM entries WHERE patient_id=? AND entry_id=?').get(patientId,document.entryId))throw Error('Embedding source missing')
        const vector=Float32Array.from(document.vector)
        if(!vector.length||vector.some(value=>!Number.isFinite(value)))throw Error('Invalid embedding')
        db.prepare('INSERT OR REPLACE INTO entry_embeddings(entry_id,model,vector) VALUES(?,?,?)').run(document.entryId,model,Buffer.from(vector.buffer))
      }
      db.exec('COMMIT')
    }catch(error){db.exec('ROLLBACK');throw error}
  }
  function indexed(actor,patientId,model) {
    scope(actor,patientId)
    const rows=db.prepare(`SELECT e.*,v.vector,EXISTS(SELECT 1 FROM entries c WHERE c.supersedes=e.entry_id) AS superseded
      FROM entry_embeddings v JOIN entries e ON e.entry_id=v.entry_id WHERE e.patient_id=? AND v.model=?`).all(patientId,model)
    return rows.map(row=>{
      const vector=new Float32Array(row.vector.byteLength/4)
      new Uint8Array(vector.buffer).set(new Uint8Array(row.vector))
      return {...unpack(row),superseded:!!row.superseded,vector}
    })
  }
  function counts(actor,patientId,model) {
    scope(actor,patientId)
    const row=db.prepare(`SELECT COUNT(e.entry_id) AS total,COUNT(v.entry_id) AS indexed
      FROM entries e LEFT JOIN entry_embeddings v ON v.entry_id=e.entry_id AND v.model=? WHERE e.patient_id=?`).get(model,patientId)
    return {total:row.total,indexed:row.indexed}
  }
  return {pending,put,indexed,counts}
}
