import { beforeEach,afterEach,it,expect } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { migrate,seed,adapter,ownerA,ownerB } from './helpers/database.js';
import { historicalFixture } from './helpers/legacy.js';
import { OwnershipMigration } from '../src/migrations/ownership.js';
import { EventRepository } from '../src/repositories/events.js';
let db:PGlite;let migration:OwnershipMigration;let event:string;let ambiguous:string;let identity:string;
const runId='00000000-0000-4000-8000-000000000400';
beforeEach(async()=>{
  db=new PGlite();await migrate(db);await seed(db);migration=new OwnershipMigration(adapter(db));
  ({event,ambiguous}=await historicalFixture(adapter(db)));
  identity=(await db.query<{id:string}>('SELECT id FROM nexo.channel_identities WHERE owner_id=$1',[ownerA])).rows[0]!.id;
});
afterEach(async()=>{await db.close();});
it('dry-runs, applies idempotently, reverts and reapplies reviewed ownership without changing history or balances',async()=>{
  const plan={runId,ownerId:ownerA,identityId:identity,eventIds:[event]};
  const before=(await db.query("SELECT to_jsonb(t)-'owner_id'-'identity_id'-'conversation_id' AS data FROM nexo.incoming_events t ORDER BY id")).rows;
  expect((await migration.apply(plan)).status).toBe('dry_run');
  expect((await db.query('SELECT * FROM nexo.ownership_backfills')).rows).toEqual([]);
  expect((await migration.apply(plan,true)).status).toBe('applied');
  expect((await migration.apply(plan,true)).status).toBe('already_applied');
  for(const table of ['jobs','technical_traces','outgoing_messages','delivery_events','send_reservations'])expect((await db.query(`SELECT 1 FROM nexo.${table} WHERE owner_id=$1`,[ownerA])).rows).toHaveLength(1);
  expect((await migration.revert(runId)).status).toBe('dry_run');
  expect((await migration.revert(runId,true)).status).toBe('reverted');
  expect((await migration.revert(runId,true)).status).toBe('already_reverted');
  expect((await migration.apply(plan,true)).status).toBe('applied');
  expect((await db.query("SELECT to_jsonb(t)-'owner_id'-'identity_id'-'conversation_id' AS data FROM nexo.incoming_events t ORDER BY id")).rows).toEqual(before);
  expect((await db.query('SELECT limit_micros,reserved_micros FROM nexo.send_budgets')).rows).toEqual([{limit_micros:100,reserved_micros:10}]);
  expect((await db.query('SELECT owner_id FROM nexo.incoming_events WHERE id=$1',[ambiguous])).rows).toEqual([{owner_id:null}]);
  expect(await new EventRepository(adapter(db),ownerA).claim()).toBeUndefined();
});
it('rejects unverifiable ownership, reused run IDs and mapping another identity',async()=>{
  const plan={runId,ownerId:ownerA,identityId:identity,eventIds:[ambiguous]};
  await expect(migration.apply(plan,true)).rejects.toThrow('ownership_not_proven');
  const b=(await db.query<{id:string}>('SELECT id FROM nexo.channel_identities WHERE owner_id=$1',[ownerB])).rows[0]!.id;
  await expect(migration.apply({...plan,ownerId:ownerB,identityId:b,eventIds:[event]},true)).rejects.toThrow('ownership_not_proven');
  await migration.apply({...plan,eventIds:[event]},true);
  await expect(migration.apply({...plan,eventIds:[ambiguous]},true)).rejects.toThrow('ownership_run_conflict');
});
it('refuses rollback after new processing or records instead of overwriting them',async()=>{
  await migration.apply({runId,ownerId:ownerA,identityId:identity,eventIds:[event]},true);
  await db.query("UPDATE nexo.incoming_events SET processed_text='new processing' WHERE id=$1",[event]);
  await expect(migration.revert(runId,true)).rejects.toThrow('rollback_unsafe_data_changed');
  expect((await db.query('SELECT processed_text,owner_id FROM nexo.incoming_events WHERE id=$1',[event])).rows).toEqual([{processed_text:'new processing',owner_id:ownerA}]);
});
it('runtime and operator cannot run migration or inspect its manifest',async()=>{
  for(const role of ['nexo_runtime','nexo_operator']) {
    await db.exec(`SET ROLE ${role}`);
    try {
      await expect(migration.apply({runId,ownerId:ownerA,identityId:identity,eventIds:[event]},true)).rejects.toThrow('migrator_required');
      await expect(db.query('SELECT * FROM nexo.ownership_backfills')).rejects.toThrow();
    } finally {await db.exec('RESET ROLE');}
  }
});
it('keeps an event quarantined when its historical reply has a different recipient',async()=>{
  await db.query('UPDATE nexo.outgoing_messages SET recipient=$2 WHERE event_id=$1',[event,'987654321']);
  await expect(migration.apply({runId,ownerId:ownerA,identityId:identity,eventIds:[event]},true)).rejects.toThrow('ownership_outgoing_not_proven');
  expect((await db.query('SELECT owner_id FROM nexo.incoming_events WHERE id=$1',[event])).rows).toEqual([{owner_id:null}]);
});
