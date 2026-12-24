import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { expect,it } from 'vitest';
import { migrate,migrationFiles,ownerA,seed } from './helpers/database.js';

it('ensaya calendar_name con rollback y conserva eventos previos como Principal',async()=>{
  const db=new PGlite(),target='20261125110000_stage10_calendar_target.sql';
  try {
    const files=migrationFiles(),index=files.indexOf(target);expect(index).toBeGreaterThan(0);
    await migrate(db,files.slice(0,index));await seed(db);
    await db.query(`INSERT INTO nexo.calendar_events(owner_id,event_id,event) VALUES($1,'previo','{"id":"previo"}')`,[ownerA]);
    await db.exec('BEGIN; ALTER TABLE nexo.calendar_events ADD COLUMN calendar_name text NULL; ROLLBACK;');
    expect((await db.query<{n:number}>(`SELECT count(*)::int n FROM information_schema.columns
      WHERE table_schema='nexo' AND table_name='calendar_events' AND column_name='calendar_name'`)).rows[0]!.n).toBe(0);
    await db.exec(readFileSync(new URL(`../supabase/migrations/${target}`,import.meta.url),'utf8'));
    expect((await db.query<{calendar_name:string|null}>(`SELECT calendar_name FROM nexo.calendar_events WHERE owner_id=$1 AND event_id='previo'`,[ownerA])).rows[0]!.calendar_name).toBeNull();
  } finally {await db.close();}
});
