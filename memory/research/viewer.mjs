import {createServer} from 'node:http';
import {readFileSync} from 'node:fs';
import {notes,questions} from './fixtures.mjs';
const read=name=>JSON.parse(readFileSync(new URL('./results/'+name+'.json',import.meta.url),'utf8'));
const data=JSON.stringify({notes,questions,retrieval:read('retrieval'),answers:read('answers'),scale:read('scale')});
const assets=new Map([['/',['index.html','text/html']],['/app.js',['app.js','text/javascript']],['/style.css',['style.css','text/css']]]);
createServer((req,res)=>{
 const path=new URL(req.url,'http://localhost').pathname;
 if(req.method==='GET'&&path==='/api/evidence'){
   res.writeHead(200,{'Content-Type':'application/json','Cache-Control':'no-store'});res.end(data);return;
 }
 if(req.method==='GET'&&assets.has(path)){
   const [name,type]=assets.get(path);res.writeHead(200,{'Content-Type':type});res.end(readFileSync(new URL('./public/'+name,import.meta.url)));return;
 }
 res.writeHead(404);res.end('Not found');
}).listen(3211,'127.0.0.1',()=>console.log('Memory field lab: http://127.0.0.1:3211'));
