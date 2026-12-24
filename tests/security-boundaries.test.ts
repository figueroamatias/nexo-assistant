import { beforeEach,afterEach,it,expect,vi } from 'vitest';
import { createHmac } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { migrate,seed,adapter,ownerA,ownerB } from './helpers/database.js';
import { EventRepository } from '../src/repositories/events.js';
import { buildApp } from '../src/routes/app.js';
import { readConfig } from '../src/config.js';
import { tick } from '../src/tasks/worker.js';
import { UserAdministration } from '../src/services/users.js';
let db:PGlite;let root:EventRepository;
beforeEach(async()=>{db=new PGlite();await migrate(db);await seed(db);root=new EventRepository(adapter(db));});
afterEach(async()=>{await db.close();});
it('starts disabled without Meta credentials and exposes no public signup or private-data endpoints',async()=>{
  const config=readConfig({DATABASE_URL:'postgres://test:test@localhost/test'});const app=buildApp(config,root,false);
  try {
    expect((await app.inject('/health')).statusCode).toBe(200);
    expect((await app.inject('/ready')).statusCode).toBe(200);
    expect((await app.inject({method:'POST',url:'/webhooks/meta',payload:'{}',headers:{'content-type':'application/json'}})).statusCode).toBe(503);
    for(const path of ['/users','/invitations','/conversations','/admin'])expect((await app.inject(path)).statusCode).toBe(404);
  } finally {await app.close();}
});
it('ignores claimed owner IDs in webhook headers/payload and resolves only the verified sender',async()=>{
  const config=readConfig({CHANNEL_MODE:'whatsapp',DATABASE_URL:'postgres://test:test@localhost/test',META_APP_SECRET:'local-test-secret-only',META_VERIFY_TOKEN:'local-test-verify-only',META_WABA_ID:'100',META_PHONE_NUMBER_ID:'200'});
  const app=buildApp(config,root,false);
  try {
    const payload=JSON.stringify({object:'whatsapp_business_account',entry:[{id:'100',changes:[{field:'messages',value:{metadata:{phone_number_id:'200'},messages:[{
      id:'forged',from:'123456789',owner_id:ownerB,type:'text',timestamp:String(Math.floor(Date.now()/1000)),text:{body:'hello'},
    }]}}]}]});
    expect((await app.inject({method:'POST',url:'/webhooks/meta',payload,headers:{'content-type':'application/json','x-owner-id':ownerB,
      'x-hub-signature-256':`sha256=${createHmac('sha256',config.META_APP_SECRET!).update(payload).digest('hex')}`}})).statusCode).toBe(200);
    expect((await db.query('SELECT owner_id FROM nexo.incoming_events')).rows).toEqual([{owner_id:ownerA}]);
  } finally {await app.close();}
});
it('stops after deactivation during audio download, clears bytes and never transcribes or sends',async()=>{
  await root.accept([{id:'audio',accountId:'100',phoneId:'200',payload:{id:'audio',from:'123456789',type:'audio',audio:{id:'300',mime_type:'audio/ogg'},timestamp:String(Math.floor(Date.now()/1000))}}]);
  const config=readConfig({CHANNEL_MODE:'local',DATABASE_URL:'postgres://test:test@localhost/test',META_WABA_ID:'100',META_PHONE_NUMBER_ID:'200',TRANSCRIPTION_PROVIDER:'gemini',GEMINI_API_KEY:'fake',GEMINI_TRANSCRIPTION_MODEL:'fake'});
  const bytes=Buffer.from('private audio');
  const transport={sendText:vi.fn(),downloadAudio:vi.fn(async()=>{await new UserAdministration(adapter(db)).deactivate(ownerA);return {bytes,mime:'audio/ogg'};})};
  const transcriber={transcribe:vi.fn()};
  await expect(tick(root,{config,transport,transcriber})).rejects.toThrow('user_unavailable');
  expect(transcriber.transcribe).not.toHaveBeenCalled();expect(transport.sendText).not.toHaveBeenCalled();
  expect(bytes.every(byte=>byte===0)).toBe(true);
  expect((await db.query('SELECT * FROM nexo.outgoing_messages')).rows).toHaveLength(0);
});
