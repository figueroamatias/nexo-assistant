import { beforeEach,afterEach,it,expect } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { migrate,migrationFiles,seed,adapter,ownerA,ownerB } from './helpers/database.js';
import { asUser } from '../src/providers/database.js';
import { UserAdministration } from '../src/services/users.js';
import { EventRepository } from '../src/repositories/events.js';
import { readConfig } from '../src/config.js';
let db:PGlite;
beforeEach(async()=>{db=new PGlite();});
afterEach(async()=>{await db.close();});
it('denies every direct legacy budget mutation and unauthorized administrative changes',async()=>{
  await migrate(db);await seed(db);await db.exec('SET ROLE nexo_runtime');
  try {
    const commands=[
      "UPDATE nexo.send_budgets SET limit_micros=999999 WHERE phone_number_id='200'",
      "UPDATE nexo.send_budgets SET reserved_micros=0 WHERE phone_number_id='200'",
      "UPDATE nexo.send_budgets SET currency='ARS' WHERE phone_number_id='200'",
      "UPDATE nexo.send_budgets SET phone_number_id='999' WHERE phone_number_id='200'",
      "INSERT INTO nexo.send_budgets(phone_number_id,currency,limit_micros) VALUES('999','USD',999999)",
      "DELETE FROM nexo.send_budgets WHERE phone_number_id='200'",
    ];
    for(const sql of commands)await expect(asUser(adapter(db),ownerA,client=>client.query(sql))).rejects.toMatchObject({code:'42501'});
    await expect(new UserAdministration(adapter(db)).setTransportBudget('200','USD',999999)).rejects.toThrow('operator_required');
  } finally {await db.exec('RESET ROLE');}
  expect((await db.query('SELECT limit_micros,reserved_micros FROM nexo.send_budgets')).rows).toEqual([{limit_micros:100,reserved_micros:0}]);
});
it('allows operator limit changes without resetting reservations and applies runtime caps without overwriting limits',async()=>{
  await migrate(db);await seed(db);
  await db.query("UPDATE nexo.send_budgets SET reserved_micros=5 WHERE phone_number_id='200'");
  await db.exec('SET ROLE nexo_operator');
  try {
    await new UserAdministration(adapter(db)).setTransportBudget('200','USD',20);
    await expect(db.query("UPDATE nexo.send_budgets SET reserved_micros=0")).rejects.toMatchObject({code:'42501'});
  } finally {await db.exec('RESET ROLE');}
  const root=new EventRepository(adapter(db));
  await root.accept([{id:'hardening',accountId:'100',phoneId:'200',payload:{id:'hardening',from:'123456789',type:'text',text:{body:'test'},timestamp:String(Math.floor(Date.now()/1000))}}]);
  const repo=root.forUser(ownerA),job=await repo.claim();await repo.processed(job!.id,job!.lease_token,'text','reply');
  const outgoing=(await db.query<{id:string}>('SELECT id FROM nexo.outgoing_messages WHERE owner_id=$1',[ownerA])).rows[0]!.id;
  const config=readConfig({CHANNEL_MODE:'local',DATABASE_URL:'postgres://test:test@localhost/test',META_WABA_ID:'100',META_PHONE_NUMBER_ID:'200',
    META_ACCESS_TOKEN:'fake',META_GRAPH_VERSION:'v99.0',WHATSAPP_SEND_ENABLED:'true',WHATSAPP_BUDGET_MICROS:'15',WHATSAPP_SERVICE_MAX_COST_MICROS:'10',
    WHATSAPP_BUDGET_CURRENCY:'USD',WHATSAPP_PRICING_VALID_UNTIL:'2099-01-01T00:00:00Z',WHATSAPP_PRICING_SOURCE:'https://developers.facebook.com/docs/whatsapp/pricing/'});
  await db.exec('SET ROLE nexo_runtime');
  try {
    const reserve=(owner:string,amount:number,cap:number,currency='USD')=>asUser(adapter(db),owner,async client=>(await client.query(
      "SELECT nexo.reserve_transport_budget($1,$2,1,'200',$3,$4,$5,'synthetic-price') AS allowed",[ownerA,outgoing,currency,amount,cap])).rows[0]!.allowed);
    await expect(reserve(ownerB,10,15)).rejects.toMatchObject({code:'42501'});
    expect(await reserve(ownerA,10,15,'ARS')).toBe(false); // No administratively provisioned budget.
    expect(await reserve(ownerA,16,100)).toBe(false); // A higher environment cap cannot raise the stored limit.
    expect(await reserve(ownerA,11,15)).toBe(false); // The environment may impose a lower ceiling.
    expect(await reserve(ownerA,10,15)).toBe(true);
    expect(await reserve(ownerA,10,15)).toBe(true); // Same outgoing/attempt does not reserve twice.
    expect((await repo.claimOutgoing(config))?.owner_id).toBe(ownerA);
  } finally {await db.exec('RESET ROLE');}
  expect((await db.query('SELECT limit_micros,reserved_micros FROM nexo.send_budgets')).rows).toEqual([{limit_micros:20,reserved_micros:15}]);
  expect((await db.query('SELECT amount_micros FROM nexo.send_reservations')).rows).toEqual([{amount_micros:10}]);
});
it('changes only the timezone default and preserves existing preferences, limits and balances',async()=>{
  const files=migrationFiles();await migrate(db,files.slice(0,-1));
  await db.query("INSERT INTO nexo.users(id,display_name) VALUES($1,'Existing')",[ownerA]);
  await db.query("INSERT INTO nexo.assistant_settings(owner_id,timezone) VALUES($1,'UTC')",[ownerA]);
  await db.exec("INSERT INTO nexo.send_budgets VALUES('200','USD',100,30)");
  await migrate(db,files.slice(-1));
  expect((await db.query('SELECT timezone FROM nexo.assistant_settings WHERE owner_id=$1',[ownerA])).rows).toEqual([{timezone:'UTC'}]);
  expect((await db.query('SELECT limit_micros,reserved_micros FROM nexo.send_budgets')).rows).toEqual([{limit_micros:100,reserved_micros:30}]);
  const next=(await db.query<{id:string}>("INSERT INTO nexo.users(display_name) VALUES('New') RETURNING id")).rows[0]!.id;
  await db.query('INSERT INTO nexo.assistant_settings(owner_id) VALUES($1)',[next]);
  expect((await db.query('SELECT timezone FROM nexo.assistant_settings WHERE owner_id=$1',[next])).rows).toEqual([{timezone:'America/Argentina/Cordoba'}]);
});
