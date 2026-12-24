// Focused stage 6 RLS checks on a disposable local PostgreSQL cluster. Never loads .env nor touches real data.
import { mkdtempSync,readFileSync,readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { createServer } from 'node:net';
import assert from 'node:assert/strict';
import pg from 'pg';
import { transactional,asUser,assertRuntimeRole } from '../src/providers/database.js';

const bin=process.env.NEXO_TEST_PG_BIN??'C:/Program Files/PostgreSQL/18/bin';
const directory=mkdtempSync(join(tmpdir(),'nexo-gmail-pg-'));const data=join(directory,'data');
const run=(name:string,args:string[])=>execFileSync(join(bin,name+(process.platform==='win32'?'.exe':'')),args,{windowsHide:true,stdio:'ignore',timeout:30000});
const probe=createServer();await new Promise<void>(resolve=>probe.listen(0,'127.0.0.1',resolve));const port=(probe.address() as {port:number}).port;await new Promise<void>(resolve=>probe.close(()=>resolve()));
const config={host:'127.0.0.1',port,database:'postgres'};
const admin=new pg.Pool({...config,user:'postgres',max:1});
const migration=new pg.Pool({...config,user:'nexo_gmail_migration',max:1});
const runtimePool=new pg.Pool({...config,user:'nexo_gmail_test_runtime',max:3});
let started=false;
try {
  run('initdb',['-D',data,'-U','postgres','--auth=trust','--encoding=UTF8','--no-locale']);
  run('pg_ctl',['-D',data,'-l',join(directory,'server.log'),'-o',`-p ${port} -h 127.0.0.1`,'-w','start']);started=true;
  await admin.query('CREATE ROLE nexo_gmail_migration LOGIN CREATEROLE NOSUPERUSER NOBYPASSRLS');
  await admin.query('GRANT CREATE ON DATABASE postgres TO nexo_gmail_migration');
  for(const file of readdirSync(new URL('../supabase/migrations/',import.meta.url)).filter(f=>f.endsWith('.sql')).sort())await migration.query(readFileSync(new URL('../supabase/migrations/'+file,import.meta.url),'utf8'));
  await admin.query('CREATE ROLE nexo_gmail_test_runtime LOGIN NOSUPERUSER NOBYPASSRLS');await admin.query('GRANT nexo_runtime TO nexo_gmail_test_runtime');
  const db=transactional(runtimePool);await assertRuntimeRole(db);
  const a='00000000-0000-4000-8000-000000006601',b='00000000-0000-4000-8000-000000006602';
  await admin.query("INSERT INTO nexo.users(id,display_name) VALUES($1,'Gmail test A'),($2,'Gmail test B')",[a,b]);
  const hex=(c:string)=>c.repeat(64);
  // Columns added by the cursor migration exist.
  const cols=(await admin.query("SELECT column_name FROM information_schema.columns WHERE table_schema='nexo' AND table_name='gmail_connections'")).rows.map(r=>r.column_name);
  assert.ok(cols.includes('review_history_id')&&cols.includes('reviewed_at'));
  // Seed one row per owner in every Gmail table (as the cluster superuser).
  for(const [o,t] of [[a,'1'],[b,'2']] as const){
    await admin.query("INSERT INTO nexo.gmail_connections(owner_id,account,email,credentials,expires_at,review_history_id,reviewed_at) VALUES($1,'personal','test@example.invalid','cipher',now()+interval '1 hour',$2,now())",[o,'hist'+t]);
    await admin.query("INSERT INTO nexo.gmail_oauth_requests(owner_id,account,ticket_hash,state_hash,browser_hash,verifier,expires_at) VALUES($1,'personal',$2,$3,$4,'v',now()+interval '10 minutes')",[o,hex(t==='1'?'a':'b'),hex(t==='1'?'c':'d'),hex('e')]);
    await admin.query("INSERT INTO nexo.gmail_alerts(owner_id,account,message_id,sender,subject) VALUES($1,'personal','m'||$2::text,'s','x')",[o,t]);
    await admin.query("INSERT INTO nexo.gmail_send_attempts(owner_id,operation_key,status) VALUES($1,'op'||$2::text,'attempted')",[o,t]);
    await admin.query("INSERT INTO nexo.gmail_sender_preferences(owner_id,account,sender_hash,preference) VALUES($1,'personal',$2,'always')",[o,hex(t==='1'?'1':'2')]);
  }
  const tables:[string,string][]=[
    ['gmail_connections',"INSERT INTO nexo.gmail_connections(owner_id,account,email,credentials,expires_at) VALUES($1,'university','x@example.invalid','c',now())"],
    ['gmail_oauth_requests',"INSERT INTO nexo.gmail_oauth_requests(owner_id,account,expires_at) VALUES($1,'university',now())"],
    ['gmail_alerts',"INSERT INTO nexo.gmail_alerts(owner_id,account,message_id,sender,subject) VALUES($1,'personal','foreign','s','x')"],
    ['gmail_send_attempts',"INSERT INTO nexo.gmail_send_attempts(owner_id,operation_key,status) VALUES($1,'foreign','attempted')"],
    ['gmail_sender_preferences',"INSERT INTO nexo.gmail_sender_preferences(owner_id,account,sender_hash,preference) VALUES($1,'personal','"+hex('f')+"','never')"]
  ];
  for(const [table,insert] of tables){
    const own=await asUser(db,a,c=>c.query(`SELECT owner_id FROM nexo.${table}`));
    assert.equal(own.rows.length,1,`${table}: A sees only its row`);assert.equal(own.rows[0]!.owner_id,a);
    await asUser(db,a,async c=>{
      assert.equal((await c.query(`UPDATE nexo.${table} SET owner_id=owner_id WHERE owner_id=$1 RETURNING 1`,[b])).rows.length,0,`${table}: A cannot update B`);
      assert.equal((await c.query(`DELETE FROM nexo.${table} WHERE owner_id=$1 RETURNING 1`,[b])).rows.length,0,`${table}: A cannot delete B`);
    });
    await assert.rejects(asUser(db,a,c=>c.query(insert,[b])),/row-level security/,`${table}: A cannot insert for B`);
    assert.equal((await admin.query(`SELECT 1 FROM nexo.${table} WHERE owner_id=$1`,[b])).rowCount,1,`${table}: B row intact`);
    assert.equal((await db.query(`SELECT 1 FROM nexo.${table}`)).rows.length,0,`${table}: no owner context sees nothing`);
  }
  // A cannot move its own row to B, and can edit the cursor columns of its own row.
  await assert.rejects(asUser(db,a,c=>c.query('UPDATE nexo.gmail_connections SET owner_id=$1 WHERE owner_id=$2',[b,a])),/row-level security/);
  await asUser(db,a,c=>c.query("UPDATE nexo.gmail_connections SET review_history_id='h9',reviewed_at=now() WHERE owner_id=$1",[a]));
  assert.equal((await admin.query('SELECT review_history_id FROM nexo.gmail_connections WHERE owner_id=$1',[a])).rows[0]!.review_history_id,'h9');
  // Inactive owners lose access.
  await admin.query("UPDATE nexo.users SET status='disabled' WHERE id=$1",[b]);
  await assert.rejects(asUser(db,b,c=>c.query('SELECT 1')),/user_unavailable/);
  await admin.query("UPDATE nexo.users SET status='active' WHERE id=$1",[b]);
  // gmail_oauth_owner: valid, current hashes only.
  const owner=async(cap:string,state:boolean)=>(await db.query('SELECT nexo.gmail_oauth_owner($1,$2) AS owner',[cap,state])).rows[0]!.owner;
  assert.equal(await owner(hex('a'),false),a);assert.equal(await owner(hex('c'),true),a);
  assert.equal(await owner(hex('b'),false),b);assert.equal(await owner(hex('d'),true),b);
  assert.equal(await owner(hex('a'),true),null,'ticket is not a state');assert.equal(await owner(hex('c'),false),null,'state is not a ticket');
  assert.equal(await owner(hex('9'),false),null,'unknown hash');assert.equal(await owner('a'.repeat(63),false),null,'wrong length');
  assert.equal(await owner('A'.repeat(64),false),null,'non-lowercase hex');assert.equal(await owner('g'.repeat(64),false),null,'non-hex');
  await admin.query("UPDATE nexo.gmail_oauth_requests SET expires_at=now()-interval '1 second' WHERE owner_id=$1",[a]);
  assert.equal(await owner(hex('a'),false),null,'expired');
  await admin.query("UPDATE nexo.users SET status='disabled' WHERE id=$1",[b]);
  assert.equal(await owner(hex('b'),false),null,'inactive owner');
  console.log('PASS stage 6 PostgreSQL: all Gmail tables (incl. sender preferences and cursor columns) isolate owners for select/update/delete/insert, inactive owners denied, gmail_oauth_owner resolves only valid current hashes.');
} finally {
  await runtimePool.end();await migration.end();await admin.end();if(started)run('pg_ctl',['-D',data,'-m','immediate','-w','stop']);
}
