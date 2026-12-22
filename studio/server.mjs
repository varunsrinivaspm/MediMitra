import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { runJourney } from './runner.mjs';
import { runEvaluation } from './evaluate.mjs';

const runs=new Map();let active=null;
const assets=new Map([['/',['index.html','text/html']],['/styles.css',['styles.css','text/css']],['/app.js',['app.js','text/javascript']]]);
const json=(res,status,value)=>{res.writeHead(status,{'Content-Type':'application/json','Cache-Control':'no-store'});res.end(JSON.stringify(value));};
const server=createServer(async(req,res)=>{
  const path=new URL(req.url,'http://localhost').pathname;
  try{
    if(req.method==='GET'&&path==='/api/evaluation')return json(res,200,runEvaluation());
    if(req.method==='POST'&&path==='/api/runs'){
      if(active)return json(res,409,{error:'A synthetic journey is already running'});
      const id=randomUUID(),record={id,status:'running',events:[]};active=id;runs.set(id,record);
      while(runs.size>12)runs.delete(runs.keys().next().value);
      void runJourney(event=>record.events.push(event)).then(result=>{record.status='complete';record.result=result;}).catch(error=>{record.status='failed';record.error=error.message;}).finally(()=>{active=null;});
      return json(res,202,{id});
    }
    if(req.method==='GET'&&path.startsWith('/api/runs/')){const record=runs.get(path.slice('/api/runs/'.length));return json(res,record?200:404,record||{error:'Run not found'});}
    if(req.method==='GET'&&assets.has(path)){const [file,type]=assets.get(path);res.writeHead(200,{'Content-Type':type,'Cache-Control':'no-store'});return res.end(await readFile(new URL('./public/'+file,import.meta.url)));}
    json(res,404,{error:'Not found'});
  }catch(error){json(res,500,{error:error.message});}
});
const port=Number(process.env.STUDIO_PORT||3210);server.listen(port,'127.0.0.1',()=>console.log(`MediMitra Product Studio http://127.0.0.1:${port}`));
