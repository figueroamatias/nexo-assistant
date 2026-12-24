// Focused stage 5 checks on a disposable local PostgreSQL cluster. Never loads .env.
import { mkdtempSync,readFileSync,readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { createServer } from 'node:net';
import assert from 'node:assert/strict';
import pg from 'pg';
import { transactional,asUser,assertRuntimeRole } from '../src/providers/database.js';
import { CalendarOAuth,calendarScope } from '../src/calendar/oauth.js';
import { GoogleHttp } from '../src/calendar/http.js';

const bin=process.env.NEXO_TEST_PG_BIN??'C:/Program Files/PostgreSQL/18/bin';
const directory=mkdtempSync(join(tmpdir(),'nexo-calendar-pg-'));const data=join(directory,'data');
const run=(name:string,args:string[])=>execFileSync(join(bin,name+(process.platform==='win32'?'.exe':'')),args,{windowsHide:true,stdio:'ignore',timeout:30000});
const probe=createServer();await new Promise<void>(resolve=>probe.listen(0,'127.0.0.1',resolve));const port=(probe.address() as {port:number}).port;await new Promise<void>(resolve=>probe.close(()=>resolve()));
const config={host:'127.0.0.1',port,database:'postgres'};
const admin=new pg.Pool({...config,user:'postgres',max:1});
const migration=new pg.Pool({...config,user:'nexo_calendar_migration',max:1});
const runtimePool=new pg.Pool({...config,user:'nexo_calendar_test_runtime',max:3});
let started=false;
try {
  run('initdb',['-D',data,'-U','postgres','--auth=trust','--encoding=UTF8','--no-locale']);
  run('pg_ctl',['-D',data,'-l',join(directory,'server.log'),'-o',`-p ${port} -h 127.0.0.1`,'-w','start']);started=true;
  await admin.query('CREATE ROLE nexo_calendar_migration LOGIN CREATEROLE NOSUPERUSER NOBYPASSRLS');
  await admin.query('GRANT CREATE ON DATABASE postgres TO nexo_calendar_migration');
  const files=readdirSync(new URL('../supabase/migrations/',import.meta.url)).filter(f=>f.endsWith('.sql')).sort();
  const target='20261125110000_stage10_calendar_target.sql',targetIndex=files.indexOf(target);assert.ok(targetIndex>=0);
  for(const file of files.slice(0,targetIndex))await migration.query(readFileSync(new URL('../supabase/migrations/'+file,import.meta.url),'utf8'));
  const dry=await migration.connect();
  try {
    await dry.query('BEGIN');await dry.query('ALTER TABLE nexo.calendar_events ADD COLUMN calendar_name text NULL');await dry.query('ROLLBACK');
  } finally {dry.release();}
  assert.equal((await migration.query(`SELECT count(*)::int n FROM information_schema.columns WHERE table_schema='nexo' AND table_name='calendar_events' AND column_name='calendar_name'`)).rows[0].n,0);
  console.log('PASS migración Calendar: ensayo BEGIN/ROLLBACK limpio; columna ausente después del rollback');
  for(const file of files.slice(targetIndex))await migration.query(readFileSync(new URL('../supabase/migrations/'+file,import.meta.url),'utf8'));
  await admin.query('CREATE ROLE nexo_calendar_test_runtime LOGIN NOSUPERUSER NOBYPASSRLS');await admin.query('GRANT nexo_runtime TO nexo_calendar_test_runtime');
  const db=transactional(runtimePool);await assertRuntimeRole(db);
  const a='00000000-0000-4000-8000-000000005501',b='00000000-0000-4000-8000-000000005502';
  await admin.query("INSERT INTO nexo.users(id,display_name) VALUES($1,'Calendar test A'),($2,'Calendar test B')",[a,b]);
  let refreshes=0;
  const fetcher:typeof fetch=async(input)=>{
    assert.equal(new URL(String(input)).hostname,'oauth2.googleapis.com');refreshes++;
    return new Response(JSON.stringify({access_token:'fake-access',refresh_token:'fake-refresh',expires_in:3600,scope:calendarScope,token_type:'Bearer'}),{status:200});
  };
  const oauth=new CalendarOAuth(db,{clientId:'fake-client',clientSecret:'fake-secret',redirectUri:'http://localhost:3000/oauth/calendar/callback',encryptionKey:Buffer.alloc(32,9).toString('base64')},new GoogleHttp(fetcher));
  const flow=await oauth.start(await oauth.issueTicket(a));
  await oauth.callback(new URL(flow.url).searchParams.get('state')!,flow.browser,'fake-code');
  assert.equal(refreshes,1);
  await asUser(db,a,c=>c.query('UPDATE nexo.calendar_connections SET expires_at=now() WHERE owner_id=$1',[a]));
  await Promise.all([asUser(db,a,c=>oauth.connection(c,a)),asUser(db,a,c=>oauth.connection(c,a))]);
  assert.equal(refreshes,2,'concurrent requests refresh only once');
  assert.equal((await asUser(db,b,c=>c.query('SELECT * FROM nexo.calendar_connections'))).rows.length,0);
  await assert.rejects(asUser(db,b,c=>c.query('INSERT INTO nexo.calendar_events(owner_id,event_id,event) VALUES($1,$2,$3)',[a,'foreign','{}'])),/row-level security/);
  assert.equal((await db.query("SELECT nexo.calendar_oauth_owner(repeat('a',64),true) AS owner")).rows[0]!.owner,null);
  assert.equal((await db.query('SELECT credentials FROM nexo.calendar_connections')).rows.length,0);
  console.log('PASS stage 5 PostgreSQL: non-superuser migration, restricted runtime, OAuth callback, owner isolation, cross-owner write denial, concurrent refresh once.');
} finally {
  await runtimePool.end();await migration.end();await admin.end();if(started)run('pg_ctl',['-D',data,'-m','immediate','-w','stop']);
}
