import { beforeEach,afterEach,it,expect,vi } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { migrate,seed,adapter,ownerA,ownerB } from './helpers/database.js';
import { EventRepository } from '../src/repositories/events.js';
import { asUser } from '../src/providers/database.js';
import { readConfig } from '../src/config.js';
import { tick } from '../src/tasks/worker.js';
import { CloudApi } from '../src/providers/whatsapp.js';
let db:PGlite;let root:EventRepository;
const config=readConfig({CHANNEL_MODE:'local',DATABASE_URL:'postgres://test:test@localhost/test',META_WABA_ID:'100',META_PHONE_NUMBER_ID:'200',
  WHATSAPP_ALLOWED_USERS:'123456789,987654321'});
const incoming=(id:string,from:string)=>({id,accountId:'100',phoneId:'200',payload:{id,from,type:'text',text:{body:`private-${id}`},timestamp:String(Math.floor(Date.now()/1000))}});
beforeEach(async()=>{db=new PGlite();await migrate(db);await seed(db);root=new EventRepository(adapter(db));});
afterEach(async()=>{await db.close();});
it('isolates conversations and rejects cross-owner processing even with known job IDs and leases',async()=>{
  await root.accept([incoming('a','123456789'),incoming('b','987654321')]);
  const a=root.forUser(ownerA),b=root.forUser(ownerB);
  const ca=await a.conversations(),cb=await b.conversations();
  expect(ca).toHaveLength(1);expect(cb).toHaveLength(1);expect(ca[0]!.id).not.toBe(cb[0]!.id);
  expect(await a.messages(String(cb[0]!.id))).toEqual([]);
  const job=await b.claim();await a.processed(job!.id,job!.lease_token,'stolen','stolen');
  expect(await a.renew(job!.id,job!.lease_token)).toBe(false);
  expect((await db.query('select * from nexo.outgoing_messages')).rows).toHaveLength(0);
  await b.processed(job!.id,job!.lease_token,'b','b');
  expect((await db.query('select owner_id,body from nexo.outgoing_messages')).rows).toEqual([{owner_id:ownerB,body:'b'}]);
  await expect(root.claim()).rejects.toThrow('user_context_required');
});
it('quarantines unowned history and unknown/revoked identities without default attribution',async()=>{
  await db.exec(`INSERT INTO nexo.incoming_events(provider_id,payload) VALUES('legacy','{}');
    INSERT INTO nexo.jobs(event_id) SELECT id FROM nexo.incoming_events`);
  await root.accept([incoming('unknown','555555555')]);
  await db.query("UPDATE nexo.channel_identities SET status='revoked' WHERE owner_id=$1",[ownerA]);
  await root.accept([incoming('revoked','123456789')]);
  expect(await root.pendingOwners()).toEqual([]);
  expect(await root.forUser(ownerA).claim()).toBeUndefined();
  expect((await db.query('select provider_id,owner_id from nexo.incoming_events')).rows).toEqual([{provider_id:'legacy',owner_id:null}]);
});
it('RLS denies owner changes, unscoped reads and other owners using the restricted runtime role',async()=>{
  await root.accept([incoming('a','123456789'),incoming('b','987654321')]);
  await db.exec('SET ROLE nexo_runtime');
  try {
    expect((await db.query('select * from nexo.incoming_events')).rows).toEqual([]);
    await asUser(adapter(db),ownerA,async client=>{
      const rows=await client.query('select owner_id from nexo.incoming_events');
      expect(rows.rows).toEqual([{owner_id:ownerA}]);
      await expect(client.query('update nexo.incoming_events set owner_id=$1',[ownerB])).rejects.toThrow();
    }).catch(error=>{if(!String(error).includes('aborted'))throw error;});
    expect((await db.query('select * from nexo.incoming_events')).rows).toEqual([]);
    await asUser(adapter(db),ownerB,async client=>expect((await client.query('select owner_id from nexo.incoming_events')).rows).toEqual([{owner_id:ownerB}]));
    await expect(db.query('select payload from nexo.incoming_events where owner_id is null')).resolves.toMatchObject({rows:[]});
    await expect(db.query('select * from nexo.users')).resolves.toMatchObject({rows:[]});
  } finally {await db.exec('RESET ROLE');}
});
it('workers rotate owners and disabled or suspended users/connections cannot produce effects',async()=>{
  await root.accept([incoming('a','123456789'),incoming('b','987654321')]);
  const services={config,transport:{sendText:vi.fn(async()=> 'never'),downloadAudio:vi.fn()},transcriber:{transcribe:vi.fn()}};
  await tick(root,services);await tick(root,services);
  expect((await db.query('select distinct owner_id from nexo.outgoing_messages')).rows).toHaveLength(2);
  expect(services.transport.sendText).not.toHaveBeenCalled();
  await db.query("UPDATE nexo.users SET status='disabled' WHERE id=$1",[ownerA]);
  await expect(root.forUser(ownerA).conversations()).rejects.toThrow('user_unavailable');
  await db.exec("UPDATE nexo.channel_connections SET status='suspended'");
  expect(await root.forUser(ownerB).claim()).toBeUndefined();
  const request=vi.fn<typeof fetch>();
  await expect(new CloudApi({...config,CHANNEL_MODE:'disabled'},request).downloadAudio({id:'300',mime_type:'audio/ogg'})).rejects.toThrow('channel_disabled');
  expect(request).not.toHaveBeenCalled();
});
