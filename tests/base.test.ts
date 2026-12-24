import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { migrate,seed,adapter,ownerA } from './helpers/database.js';
import { createHmac } from 'node:crypto';
import { EventRepository } from '../src/repositories/events.js';
import { buildApp } from '../src/routes/app.js';
import { readConfig } from '../src/config.js';
const config=readConfig({CHANNEL_MODE:'whatsapp',DATABASE_URL:'postgres://test:test@localhost/test',META_APP_SECRET:'local-test-secret-only',META_VERIFY_TOKEN:'local-test-verify-only',WHATSAPP_ALLOWED_USER:'123456789',META_WABA_ID:'100',META_PHONE_NUMBER_ID:'200'});
let db:PGlite;
let repo:EventRepository;
let app:ReturnType<typeof buildApp>;
beforeEach(async()=>{
  db=new PGlite();await migrate(db);await seed(db);
  repo=new EventRepository(adapter(db),ownerA);
  app=buildApp(config,repo,false);
});
afterEach(async()=>{await app.close();await db.close();});
function body(from='123456789',id='test-id') {return JSON.stringify({object:'whatsapp_business_account',entry:[{id:'100',changes:[{field:'messages',value:{metadata:{phone_number_id:'200'},messages:[{id,from,type:'text',timestamp:String(Math.floor(Date.now()/1000)),text:{body:'test private content'}}]}}]}]});}
function send(payload=body(),signature?:string) {return app.inject({method:'POST',url:'/webhooks/meta',headers:{'content-type':'application/json','x-hub-signature-256':signature??`sha256=${createHmac('sha256',config.META_APP_SECRET!).update(payload).digest('hex')}`},payload});}
describe('stage 1',()=>{
  it('health, readiness and challenge',async()=>{
    expect((await app.inject('/health')).statusCode).toBe(200);
    expect((await app.inject('/ready')).statusCode).toBe(200);
    expect((await app.inject(`/webhooks/meta?hub.mode=subscribe&hub.verify_token=${config.META_VERIFY_TOKEN}&hub.challenge=123`)).body).toBe('123');
    expect((await app.inject('/webhooks/meta?hub.mode=subscribe&hub.verify_token=wrong&hub.challenge=123')).statusCode).toBe(403);
  });
  it('starts HTTP and serves readiness over a real socket',async()=>{
    const address=await app.listen({host:'127.0.0.1',port:0});
    expect((await fetch(`${address}/health`)).status).toBe(200);
    expect(await (await fetch(`${address}/ready`)).json()).toEqual({status:'ready'});
  });
  it('rejects invalid signatures and malformed deliveries',async()=>{
    expect((await send(body(),'sha256='+'0'.repeat(64))).statusCode).toBe(401);
    expect((await send('{')).statusCode).toBe(400);
    expect((await db.query('select * from nexo.jobs')).rows).toHaveLength(0);
  });
  it('deduplicates even repeated items in one delivery and filters senders',async()=>{
    expect((await send()).statusCode).toBe(200);expect((await send()).statusCode).toBe(200);
    await send(body('999999999','not-authorized'));
    expect((await db.query('select * from nexo.jobs')).rows).toHaveLength(1);
    const job=await repo.claim();await repo.processed(job!.id,job!.lease_token,'test','Recibido');
    expect(await repo.claim()).toBeUndefined();
    expect((await db.query('select * from nexo.outgoing_messages')).rows).toHaveLength(1);
    expect((await db.query('select * from nexo.technical_traces')).rows).toHaveLength(2);
    expect((await db.query('select status from nexo.jobs')).rows).toEqual([{status:'done'}]);
  });
  it('recovers expired leases and rejects stale completion',async()=>{
    await send();const first=await repo.claim();
    expect(await repo.claim()).toBeUndefined();
    await db.exec("update nexo.jobs set lease_until=now()-interval '1 minute'");
    const second=await new EventRepository(repo.db,ownerA).claim();
    await repo.complete(first!.id,first!.lease_token);
    expect((await db.query("select * from nexo.technical_traces where code='stage1_received'")).rows).toHaveLength(0);
    await repo.complete(second!.id,second!.lease_token);
    expect((await db.query("select * from nexo.technical_traces where code='stage1_received'")).rows).toHaveLength(1);
  });
  it('backs off failures and exhausts abandoned jobs',async()=>{
    await send();const job=await repo.claim();await repo.fail(job!.id,job!.lease_token);
    expect(await repo.claim()).toBeUndefined();
    await db.exec("update nexo.jobs set status='running',attempts=5,lease_until=now()-interval '1 minute'");
    await repo.reap();expect((await db.query('select status from nexo.jobs')).rows).toEqual([{status:'failed'}]);
  });
  it('rolls back delivery if queue insertion fails',async()=>{
    await db.exec("alter table nexo.jobs add constraint reject_test check (false)");
    expect((await send()).statusCode).toBe(503);
    expect((await db.query('select * from nexo.incoming_events')).rows).toHaveLength(0);
  });
  it('reports unavailable dependency without leaking errors',async()=>{
    repo.ready=async()=>{throw new Error('secret-password');};
    const response=await app.inject('/ready');expect(response.statusCode).toBe(503);
    expect(response.body).not.toContain('secret-password');
  });
  it('configuration errors omit secret values',()=>{
    expect(()=>readConfig({CHANNEL_MODE:'whatsapp',DATABASE_URL:'secret-password'})).toThrow('Invalid configuration:');
    expect(readConfig({DATABASE_URL:'postgres://test:test@localhost/test'}).GEMINI_LLM_RESERVATION_TOKENS).toBe(9000);
    expect(()=>readConfig({DATABASE_URL:'postgres://test:test@localhost/test',GEMINI_LLM_RESERVATION_TOKENS:'50000'})).toThrow('Invalid configuration:');
    try {readConfig({CHANNEL_MODE:'whatsapp',DATABASE_URL:'secret-password'});}catch(error){expect(String(error)).not.toContain('secret-password');}
  });
});

