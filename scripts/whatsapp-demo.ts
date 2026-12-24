import { PGlite } from '@electric-sql/pglite';
import { migrate,seed,adapter,ownerA } from '../tests/helpers/database.js';
import { createHash, createHmac } from 'node:crypto';
import { readConfig } from '../src/config.js';
import { EventRepository } from '../src/repositories/events.js';
import { buildApp } from '../src/routes/app.js';
import { tick } from '../src/tasks/worker.js';
import { CloudApi } from '../src/providers/whatsapp.js';
import { GeminiTranscriber } from '../src/providers/transcription.js';

// Fully isolated demonstration: real HTTP ingress and SQL, simulated provider HTTP only.
const config=readConfig({CHANNEL_MODE:'whatsapp',DATABASE_URL:'postgres://test:test@localhost/test',META_APP_SECRET:'local-demo-secret-only',META_VERIFY_TOKEN:'local-demo-verify-only',
  WHATSAPP_ALLOWED_USER:'123456789',META_WABA_ID:'100',META_PHONE_NUMBER_ID:'200',META_ACCESS_TOKEN:'fake-meta-token',META_GRAPH_VERSION:'v99.0',
  WHATSAPP_SEND_ENABLED:'true',WHATSAPP_BUDGET_MICROS:'100',WHATSAPP_SERVICE_MAX_COST_MICROS:'10',WHATSAPP_BUDGET_CURRENCY:'USD',
  WHATSAPP_PRICING_VALID_UNTIL:'2099-01-01T00:00:00Z',WHATSAPP_PRICING_SOURCE:'https://developers.facebook.com/docs/whatsapp/pricing/',
  TRANSCRIPTION_PROVIDER:'gemini',GEMINI_API_KEY:'fake-gemini-key',GEMINI_TRANSCRIPTION_MODEL:'fake-model'});
const audio=Buffer.from('synthetic audio fixture');
let sends=0;let transcriptions=0;
const providerFetch:typeof fetch=async(input,init)=>{
  const url=String(input);
  if(url.includes('generativelanguage.googleapis.com')) {transcriptions++;return Response.json({candidates:[{content:{parts:[{text:'transcripción sintética'}]}}]});}
  if(url.endsWith('/messages')) {sends++;return Response.json({messages:[{id:`wamid.demo.out.${sends}`}],request_accepted:!!init?.body});}
  if(url.startsWith('https://graph.facebook.com/'))return Response.json({url:'https://lookaside.fbsbx.com/audio',mime_type:'audio/ogg',file_size:audio.length,sha256:createHash('sha256').update(audio).digest('base64')});
  if(url==='https://lookaside.fbsbx.com/audio')return new Response(audio,{headers:{'content-type':'audio/ogg'}});
  throw new Error('Unexpected provider request');
};
const db=new PGlite();
await migrate(db);await seed(db);
const repo=new EventRepository(adapter(db),ownerA);
const app=buildApp(config,repo,false);
function envelope(messages:unknown[]=[],statuses:unknown[]=[]) {return JSON.stringify({object:'whatsapp_business_account',entry:[{id:'100',changes:[{field:'messages',value:{metadata:{phone_number_id:'200'},messages,statuses}}]}]});}
try {
  const address=await app.listen({host:'127.0.0.1',port:0});
  const post=async(payload:string)=>{
    const response=await fetch(`${address}/webhooks/meta`,{method:'POST',headers:{'content-type':'application/json','x-hub-signature-256':`sha256=${createHmac('sha256',config.META_APP_SECRET!).update(payload).digest('hex')}`},body:payload});
    await response.body?.cancel();if(response.status!==200)throw new Error('Demo ingress failed');
  };
  const timestamp=String(Math.floor(Date.now()/1000));
  for(const type of ['text','audio']) {
    const payload=envelope([{id:`wamid.demo.in.${type}`,from:'123456789',timestamp,type,...(type==='text'?{text:{body:'mensaje sintético'}}:{audio:{id:'300',mime_type:'audio/ogg'}})}]);
    await post(payload);await post(payload);
  }
  const services={config,transport:new CloudApi(config,providerFetch),transcriber:new GeminiTranscriber(config,providerFetch)};
  await tick(repo,services);await tick(repo,services);await tick(repo,services);
  const rows=(await db.query<{id:string;provider_id:string}>('select id,provider_id from nexo.outgoing_messages')).rows;
  for(const row of rows)await post(envelope([],[{id:row.provider_id,recipient_id:'123456789',timestamp,status:'sent',biz_opaque_callback_data:row.id}]));
  const traces=(await db.query<{code:string;n:number}>('select code,count(*)::int as n from nexo.technical_traces group by code order by code')).rows;
  const deliveries=(await db.query<{n:number}>("select count(*)::int as n from nexo.delivery_events where status='sent'")).rows[0]!.n;
  if(sends!==2 || transcriptions!==1 || deliveries!==2)throw new Error('Demo invariant failed');
  console.log(JSON.stringify({mode:'simulated_providers',text_and_audio:'passed',duplicate_ingress:'deduplicated',traces,sends,transcriptions,sent_webhooks:deliveries}));
} finally {await app.close();await db.close();audio.fill(0);}
