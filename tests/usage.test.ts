import { beforeEach,afterEach,it,expect } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { migrate,seed,adapter,ownerA,ownerB } from './helpers/database.js';
import { UsageService } from '../src/services/usage.js';
import { AssistantSettings } from '../src/services/settings.js';
import { asUser } from '../src/providers/database.js';
import { EventRepository } from '../src/repositories/events.js';
import { readConfig } from '../src/config.js';
let db:PGlite;
beforeEach(async()=>{db=new PGlite();await migrate(db);await seed(db);});
afterEach(async()=>{await db.close();});
it('enforces independent personal limits plus global limits and idempotent reservations',async()=>{
  await db.exec("UPDATE nexo.usage_budgets SET limit_amount=2 WHERE metric='transcription_calls' AND owner_id IS NULL");
  await db.query("UPDATE nexo.usage_budgets SET limit_amount=1 WHERE metric='transcription_calls' AND owner_id=$1",[ownerA]);
  const a=new UsageService(adapter(db),ownerA),b=new UsageService(adapter(db),ownerB);
  expect(await a.reserve('a',1,'transcription_calls','calls',1)).toBe(true);
  expect(await a.reserve('a',1,'transcription_calls','calls',1)).toBe(true);
  expect(await a.reserve('a2',1,'transcription_calls','calls',1)).toBe(false);
  expect(await b.reserve('b',1,'transcription_calls','calls',1)).toBe(true);
  expect(await b.reserve('b2',1,'transcription_calls','calls',1)).toBe(false);
  expect((await db.query("select allocated_amount from nexo.usage_budgets where owner_id is null and metric='transcription_calls'")).rows).toEqual([{allocated_amount:2}]);
  await a.outcome('a',1,'transcription_calls','uncertain');
  expect(await a.reserve('a2',1,'transcription_calls','calls',1)).toBe(false);
  expect((await a.report()).usage).toEqual([{metric:'transcription_calls',unit:'calls',outcome:'uncertain',attempts:1,quantity:'1'}]);
});
it('denies missing budgets, different currencies and disabled owners',async()=>{
  const a=new UsageService(adapter(db),ownerA);
  expect(await a.reserve('a',1,'whatsapp_cost','ARS',10)).toBe(false);
  await db.query("UPDATE nexo.users SET status='disabled' WHERE id=$1",[ownerA]);
  await expect(a.reserve('a',1,'transcription_calls','calls',1)).rejects.toThrow('user_unavailable');
});
it('isolates assistant settings, validates fields and never accepts credential-shaped preferences',async()=>{
  const a=new AssistantSettings(adapter(db),ownerA),b=new AssistantSettings(adapter(db),ownerB);
  await a.update({timezone:'UTC',locale:'en',transcriptionEnabled:false,preferences:{tone:'concise'}});
  expect((await a.get())?.timezone).toBe('UTC');expect((await b.get())?.timezone).toBe('America/Argentina/Cordoba');
  await expect(a.update({timezone:'invalid-zone',locale:'en',transcriptionEnabled:false,preferences:{}})).rejects.toThrow('invalid_assistant_settings');
  await expect(a.update({timezone:'UTC',locale:'en',transcriptionEnabled:false,preferences:{token:'private'}})).rejects.toThrow('invalid_assistant_settings');
});
it('runtime cannot change budgets or reserve against a different owner even with a forged function parameter',async()=>{
  await db.exec('SET ROLE nexo_runtime');
  try {
    await expect(asUser(adapter(db),ownerA,client=>client.query('SELECT nexo.reserve_usage($1,$2,1,$3,$4,1)',[ownerB,'forged','transcription_calls','calls']))).rejects.toThrow('usage_denied');
    await expect(asUser(adapter(db),ownerA,client=>client.query('UPDATE nexo.usage_budgets SET limit_amount=999999 WHERE owner_id=$1',[ownerB]))).rejects.toThrow();
    const report=await new UsageService(adapter(db),ownerA).report();expect(report.budgets).toHaveLength(2);
    expect((await db.query('select * from nexo.usage_budgets')).rows).toHaveLength(0);
  } finally {await db.exec('RESET ROLE');}
});
it('rolls back transport and usage allocations together when a personal send budget is exhausted',async()=>{
  const root=new EventRepository(adapter(db));
  for(const [id,from] of [['a','123456789'],['b','987654321']])await root.accept([{id:id!,accountId:'100',phoneId:'200',
    payload:{id,from,type:'text',text:{body:'private'},timestamp:String(Math.floor(Date.now()/1000))}}]);
  for(const owner of [ownerA,ownerB]) {const repo=root.forUser(owner);const job=await repo.claim();await repo.processed(job!.id,job!.lease_token,'test','reply');}
  await db.query("UPDATE nexo.usage_budgets SET limit_amount=0 WHERE owner_id=$1 AND metric='whatsapp_cost'",[ownerA]);
  const config=readConfig({CHANNEL_MODE:'local',DATABASE_URL:'postgres://test:test@localhost/test',META_WABA_ID:'100',META_PHONE_NUMBER_ID:'200',
    META_ACCESS_TOKEN:'fake',META_GRAPH_VERSION:'v99.0',WHATSAPP_SEND_ENABLED:'true',WHATSAPP_BUDGET_MICROS:'100',
    WHATSAPP_SERVICE_MAX_COST_MICROS:'10',WHATSAPP_BUDGET_CURRENCY:'USD',WHATSAPP_PRICING_VALID_UNTIL:'2099-01-01T00:00:00Z',
    WHATSAPP_PRICING_SOURCE:'https://developers.facebook.com/docs/whatsapp/pricing/'});
  expect(await root.forUser(ownerA).claimOutgoing(config)).toBeUndefined();
  expect((await db.query('select * from nexo.send_reservations')).rows).toEqual([]);
  expect((await db.query('select * from nexo.usage_reservations')).rows).toEqual([]);
  expect((await db.query('select attempts,error_code from nexo.outgoing_messages where owner_id=$1',[ownerA])).rows).toEqual([{attempts:0,error_code:'usage_limit_exhausted'}]);
  expect((await root.forUser(ownerB).claimOutgoing(config))?.owner_id).toBe(ownerB);
  expect((await db.query('select reserved_micros from nexo.send_budgets')).rows).toEqual([{reserved_micros:10}]);
});
