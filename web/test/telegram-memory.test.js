'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {createServer}=require('node:http');
const {createHash}=require('node:crypto');
const {setTimeout:delay}=require('node:timers/promises');

const patientId=chatId=>'tg-'+createHash('sha256').update('medimitra:'+chatId).digest('hex').slice(0,16);
const listen=server=>new Promise(resolve=>server.listen(0,'127.0.0.1',()=>resolve('http://127.0.0.1:'+server.address().port)));
const close=server=>new Promise(resolve=>server.close(resolve));

test('Telegram actual memory command reads active and corrected history, scopes owner chat and handles missing facts',async()=>{
  const {createMemoryServer,demoCredentials}=await import('../../memory/server.js');
  const {memoryClient}=await import('../../memory/client.js');
  const memory=createMemoryServer({path:':memory:',credentials:demoCredentials});
  const url=await listen(memory.server);
  const incoming=[
    {chat:101,text:'/memory'},
    {chat:101,text:'/memory Example Med'},
    {chat:101,text:'/memory UnrecordedZorbital'},
    {chat:101,text:'/memory Example Med UnrecordedZorbital'},
    {chat:202,text:'/memory'},
    {chat:101,type:'group',text:'/memory'},
  ];
  const replies=[];
  const fake=createServer(async(req,res)=>{
    let raw='';for await(const chunk of req)raw+=chunk;
    const body=JSON.parse(raw||'{}');
    const method=req.url.split('/').at(-1);
    let result=true;
    if(method==='getMe')result={username:'synthetic_bot'};
    if(method==='getUpdates'){
      await delay(15);
      result=incoming.map((message,index)=>({update_id:index+1,message:{message_id:index+1,chat:{id:message.chat,type:message.type||'private'},text:message.text}})).filter(update=>update.update_id>=body.offset);
    }
    if(method==='sendMessage')replies.push(body);
    res.setHeader('Content-Type','application/json');res.end(JSON.stringify({ok:true,result}));
  });
  const fakeUrl=await listen(fake);
  const config={TELEGRAM_API_BASE:fakeUrl,TELEGRAM_BOT_TOKEN:'fake-token',TELEGRAM_ALLOWED_CHAT_ID:'101',MEMORY_URL:url,TELEGRAM_MEMORY_TOKEN:'demo-telegram-token'};
  const previous=Object.fromEntries(Object.keys(config).map(key=>[key,process.env[key]]));
  Object.assign(process.env,config);
  let bot;
  try {
    const telegram=memoryClient({url,token:'demo-telegram-token',patientId:patientId(101)});
    const voice=memoryClient({url,token:'demo-voice-token',patientId:patientId(101)});
    const other=memoryClient({url,token:'demo-telegram-token',patientId:patientId(202)});
    const old=await telegram.update('visit-1','Fictional Example Med 10 mg.','tele-old');
    await voice.correct('visit-2','Fictional Example Med 20 mg.','voice-correction',old.entryId,{factKey:'medication-dose:example-med',factValue:'20 mg',effectiveOn:'2026-12-22'});
    await other.update('visit-3','Other patient secret-marker-99mg.','other');
    bot=require('../telegram').start({port:0,aiEnabled:false});
    for(let attempt=0;attempt<100&&replies.length<4;attempt++)await delay(20);
    await delay(100);
    assert.equal(replies.length,4);
    assert.ok(replies.every(reply=>reply.chat_id===101&&!reply.text.includes('secret-marker')));
    const active=replies.find(reply=>reply.text.includes('20 mg')&&!reply.text.includes('10 mg'));
    assert.match(active.text,/Effective 2026-12-22/);
    const history=replies.find(reply=>reply.text.includes('corrected, historical')&&!reply.text.includes('Only partial matches'));
    assert.match(history.text,/10 mg/);
    assert.match(history.text,/20 mg/);
    assert.ok(replies.some(reply=>reply.text==='No matching memories.'));
    assert.ok(replies.some(reply=>reply.text.includes('Only partial matches found.')));
  } finally {
    bot?.stop();
    await delay(40);
    await close(fake);
    await close(memory.server);
    memory.close();
    for(const [key,value] of Object.entries(previous)){if(value===undefined)delete process.env[key];else process.env[key]=value;}
  }
});
