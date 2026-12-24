import { it,expect } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { migrate,migrationFiles,seed,ownerA,ownerB } from './helpers/database.js';

it('expands historical data without changing IDs, content, timestamps, states or budgets',async()=>{
  const db=new PGlite();
  try {
    await migrate(db,migrationFiles().slice(0,2));
    await db.exec(`INSERT INTO nexo.incoming_events(provider_id,payload) VALUES('legacy','{"text":"private"}');
      INSERT INTO nexo.jobs(event_id,status) SELECT id,'done' FROM nexo.incoming_events;
      INSERT INTO nexo.send_budgets VALUES('200','USD',100,30)`);
    const before=(await db.query('select id,provider_id,payload,received_at from nexo.incoming_events')).rows;
    await migrate(db,migrationFiles().slice(2));
    expect((await db.query('select id,provider_id,payload,received_at from nexo.incoming_events')).rows).toEqual(before);
    expect((await db.query('select owner_id from nexo.incoming_events')).rows).toEqual([{owner_id:null}]);
    expect((await db.query('select status,owner_id from nexo.jobs')).rows).toEqual([{status:'done',owner_id:null}]);
    expect((await db.query('select reserved_micros from nexo.send_budgets')).rows).toEqual([{reserved_micros:30}]);
  } finally {await db.close();}
});

it('rejects cross-owner conversations and ambiguous active channel identities',async()=>{
  const db=new PGlite();
  try {
    await migrate(db);await seed(db);
    const identity=(await db.query<{id:string}>('select id from nexo.channel_identities where owner_id=$1',[ownerA])).rows[0]!.id;
    await expect(db.query('insert into nexo.conversations(owner_id,identity_id) values($1,$2)',[ownerB,identity])).rejects.toThrow();
    await expect(db.query(`INSERT INTO nexo.channel_identities(owner_id,connection_id,external_subject,verified_at)
      SELECT $1,connection_id,external_subject,now() FROM nexo.channel_identities WHERE id=$2`,[ownerB,identity])).rejects.toThrow();
    await expect(db.query(`insert into nexo.incoming_events(provider_id,payload,owner_id) values('partial','{}',$1)`,[ownerA])).rejects.toThrow();
  } finally {await db.close();}
});
