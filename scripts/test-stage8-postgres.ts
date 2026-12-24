// Etapa 8 · concurrencia real en un clúster PostgreSQL descartable (no lee .env ni toca bases existentes).
// Migraciones aplicadas con un rol no superusuario; el backend corre con un login miembro de nexo_runtime (RLS real).
import { mkdtempSync,readFileSync,readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { createServer } from 'node:net';
import assert from 'node:assert/strict';
import pg from 'pg';
import { transactional,asUser,assertRuntimeRole } from '../src/providers/database.js';
import { EventRepository } from '../src/repositories/events.js';
import { readConfig } from '../src/config.js';
import { tick } from '../src/tasks/worker.js';
import { AutomationRunner } from '../src/automations/runner.js';
import { DailySummary } from '../src/automations/summary.js';
import { localDay,zonedInstant } from '../src/automations/time.js';
import { finalNoticeText,freeWarningText } from '../src/services/meta-budget.js';
import { schedule,cancelNotifications } from '../src/reminders/service.js';
import type { GmailService } from '../src/gmail/service.js';

const bin=process.env.NEXO_TEST_PG_BIN??(process.platform==='win32'?'C:/Program Files/PostgreSQL/18/bin':'/usr/lib/postgresql/18/bin');
const dir=mkdtempSync(join(tmpdir(),'nexo-stage8-pg-'));const data=join(dir,'data');
const ext=process.platform==='win32'?'.exe':'';
const run=(name:string,args:string[])=>execFileSync(join(bin,name+ext),args,{windowsHide:true,stdio:'ignore',timeout:60000});
const probe=createServer();await new Promise<void>(r=>probe.listen(0,'127.0.0.1',r));
const port=(probe.address() as {port:number}).port;await new Promise<void>(r=>probe.close(()=>r()));
const A='00000000-0000-4000-8000-000000000001';
let started=false;
const pools:pg.Pool[]=[];
const pool=(user:string,database='nexo_test',max=4)=>{const p=new pg.Pool({host:'127.0.0.1',port,user,database,max});pools.push(p);return p;};
try {
  run('initdb',['-D',data,'-U','postgres','--auth=trust','--encoding=UTF8','--no-locale']);
  run('pg_ctl',['-D',data,'-l',join(dir,'server.log'),'-o',`-p ${port} -h 127.0.0.1`,'-w','start']);started=true;
  const boot=pool('postgres','postgres',1);
  console.log(`PostgreSQL ${(await boot.query('SHOW server_version')).rows[0].server_version as string}`);
  await boot.query('CREATE ROLE nexo_migration_admin LOGIN CREATEROLE NOSUPERUSER NOBYPASSRLS');
  await boot.query('CREATE DATABASE nexo_test OWNER nexo_migration_admin');
  const admin=pool('postgres');
  await admin.query('CREATE ROLE anon NOLOGIN;CREATE ROLE authenticated NOLOGIN');
  const migrator=pool('nexo_migration_admin','nexo_test',1);
  const files=readdirSync(new URL('../supabase/migrations/',import.meta.url)).filter(f=>f.endsWith('.sql')).sort();
  for(const file of files)await transactional(migrator).transaction(c=>c.query(readFileSync(new URL(`../supabase/migrations/${file}`,import.meta.url),'utf8')));
  console.log(`PASS ${files.length} migraciones (incluida etapa 8) con rol no superusuario`);
  await admin.query('CREATE ROLE nexo_stage8_login LOGIN IN ROLE nexo_runtime');
  // Seed (as superuser): one user, one WhatsApp identity, an open 24 h window and generous lifetime caps.
  await admin.query(`INSERT INTO nexo.users(id,display_name) VALUES($1,'A');INSERT INTO nexo.assistant_settings(owner_id) VALUES($1)`.replace('$1',`'${A}'`).replace('$1',`'${A}'`));
  await admin.query(`INSERT INTO nexo.send_budgets(phone_number_id,currency,limit_micros) VALUES('200','USD',1000000)`);
  await admin.query(`INSERT INTO nexo.usage_budgets(owner_id,metric,unit,limit_amount) VALUES(NULL,'whatsapp_cost','USD',1000000),('${A}','whatsapp_cost','USD',1000000)`);
  const conn=(await admin.query(`INSERT INTO nexo.channel_connections(channel,external_account_id,external_endpoint_id,status) VALUES('whatsapp','100','200','active') RETURNING id`)).rows[0].id;
  const identity=(await admin.query(`INSERT INTO nexo.channel_identities(owner_id,connection_id,external_subject,verified_at) VALUES('${A}',$1,'123456789',now()) RETURNING id`,[conn])).rows[0].id;
  const conversation=(await admin.query(`INSERT INTO nexo.conversations(owner_id,identity_id) VALUES('${A}',$1) RETURNING id`,[identity])).rows[0].id;
  await admin.query(`INSERT INTO nexo.incoming_events(provider_id,payload,account_id,phone_number_id,owner_id,identity_id,conversation_id,processed_at)
    VALUES('w',$1::jsonb,'100','200','${A}',$2,$3,now())`,[JSON.stringify({id:'w',from:'123456789',type:'text',timestamp:String(Math.floor(Date.now()/1000)),text:{body:'x'}}),identity,conversation]);
  await admin.query(`UPDATE nexo.meta_budget_policy SET free_service_limit=10,free_service_warn=6,paid_limit_micros=0,paid_warn_micros=0`);
  for(let i=0;i<30;i++)await admin.query(`SELECT nexo.enqueue_notification('${A}','reminder:c${i}','aviso ${i}',now()+interval '1 hour')`);

  const config=readConfig({CHANNEL_MODE:'whatsapp',DATABASE_URL:'postgres://x:x@localhost/x',META_APP_SECRET:'local-regression-secret',META_VERIFY_TOKEN:'local-regression-verify',
    META_WABA_ID:'100',META_PHONE_NUMBER_ID:'200',META_ACCESS_TOKEN:'fake',META_GRAPH_VERSION:'v99.0',WHATSAPP_SEND_ENABLED:'true',WHATSAPP_BUDGET_MICROS:'1000000',
    WHATSAPP_SERVICE_MAX_COST_MICROS:'1',WHATSAPP_BUDGET_CURRENCY:'USD',WHATSAPP_PRICING_VALID_UNTIL:'2099-01-01T00:00:00Z',WHATSAPP_PRICING_SOURCE:'https://developers.facebook.com/docs/whatsapp/pricing/'});
  // 1) Two workers (separate pools/processes) racing over the same outbox and the same monthly counters.
  const sent:string[]=[];
  const transport={sendText:async(_to:string,text:string,id:string)=>{sent.push(text);await new Promise(r=>setTimeout(r,Math.random()*15));return `wamid.${id}`;},downloadAudio:async()=>{throw new Error('no');}};
  const services={config,transport,transcriber:{transcribe:async()=>'t'}};
  const w1=pool('nexo_stage8_login','nexo_test',8),w2=pool('nexo_stage8_login','nexo_test',8);
  await assertRuntimeRole(w1);
  const r1=new EventRepository(transactional(w1)),r2=new EventRepository(transactional(w2));
  const worker=async(repo:EventRepository)=>{for(let i=0;i<40;i++){await tick(repo,services);}};
  // Eight concurrent workers (T-030): with four, the lost free warning showed up in 2 of 7 runs; with eight, in 6 of 6.
  await Promise.all([r1,r2,r1,r2,r1,r2,r1,r2].map(worker));
  const period=(await admin.query('SELECT free_used FROM nexo.meta_periods')).rows[0];
  assert.equal(period.free_used,10,'free tier counter never exceeds the limit');
  assert.equal(sent.length,10,'exactly the free tier is sent');
  assert.equal(sent.filter(t=>t===freeWarningText).length,1,'free warning once');
  assert.equal(sent.filter(t=>t===finalNoticeText).length,1,'final notice once');
  assert.equal(new Set(sent).size,sent.length,'no message sent twice');
  assert.equal((await admin.query("SELECT count(*)::int n FROM nexo.meta_charges")).rows[0].n,10);
  console.log('PASS ocho workers simultáneos: 10/10 gratis, aviso y aviso final únicos, sin duplicados');

  // 2) Two concurrent cron passes over due reminders: each notification queued once.
  const rid=(await admin.query(`INSERT INTO nexo.reminders(owner_id,source,title,due_at) VALUES('${A}','manual','Parcial',now()+interval '2 days') RETURNING id`)).rows[0].id;
  for(let m=0;m<20;m++)await admin.query(`INSERT INTO nexo.reminder_notifications(owner_id,reminder_id,minutes_before,notify_at,body) VALUES('${A}',$1,$2,now()-interval '1 minute',$3)`,[rid,m+1,`r${m+1}`]);
  // Like Supabase's cron role: not superuser, no BYPASSRLS, not the table owner; only member of nexo_runtime.
  await admin.query('CREATE ROLE nexo_cron LOGIN NOSUPERUSER NOBYPASSRLS IN ROLE nexo_runtime');
  const c1=pool('nexo_cron'),c2=pool('nexo_cron');
  await admin.query('UPDATE nexo.meta_owner_periods SET exhausted_at=NULL');
  const [q1,q2]=await Promise.all([c1.query('SELECT nexo.automation_cron_queue() n'),c2.query('SELECT nexo.automation_cron_queue() n')]);
  assert.equal(q1.rows[0].n+q2.rows[0].n,20);
  assert.equal((await admin.query("SELECT count(*)::int n FROM nexo.outgoing_messages WHERE notification_key LIKE 'reminder:'||$1||':%'",[rid])).rows[0].n,20);
  assert.equal((await c1.query('SELECT nexo.wake_needed() w')).rows[0].w,true);
  console.log('PASS dos pasadas de pg_cron simultáneas (rol sin BYPASSRLS): cada aviso encolado una sola vez; wake_needed=true');

  // One owner's failure is contained; a later owner still queues and wakes Render.
  const B='00000000-0000-4000-8000-000000000000';
  await admin.query(`INSERT INTO nexo.users(id,display_name) VALUES($1,'B')`,[B]);
  const broken=(await admin.query(`INSERT INTO nexo.reminders(owner_id,source,title,due_at) VALUES($1,'manual','Broken',now()+interval '1 day') RETURNING id`,[B])).rows[0].id;
  await admin.query(`INSERT INTO nexo.reminder_notifications(owner_id,reminder_id,minutes_before,notify_at,body)
    VALUES($1,$2,0,now()-interval '1 minute','broken')`,[B,broken]);
  await admin.query(`CREATE FUNCTION nexo.test_queue_failure() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
    IF NEW.owner_id='${B}' THEN RAISE EXCEPTION 'synthetic owner failure'; END IF; RETURN NEW; END $$`);
  await admin.query(`CREATE TRIGGER test_queue_failure BEFORE UPDATE ON nexo.reminder_notifications
    FOR EACH ROW EXECUTE FUNCTION nexo.test_queue_failure()`);
  const healthy=(await admin.query(`INSERT INTO nexo.reminders(owner_id,source,title,due_at) VALUES($1,'manual','Healthy',now()+interval '1 day') RETURNING id`,[A])).rows[0].id;
  await admin.query(`INSERT INTO nexo.reminder_notifications(owner_id,reminder_id,minutes_before,notify_at,body)
    VALUES($1,$2,0,now()-interval '1 minute','healthy')`,[A,healthy]);
  assert.equal((await c1.query('SELECT nexo.automation_cron_queue() n')).rows[0].n,1);
  assert.equal((await admin.query('SELECT status FROM nexo.reminder_notifications WHERE reminder_id=$1',[broken])).rows[0].status,'pending');
  assert.equal((await admin.query('SELECT status FROM nexo.reminder_notifications WHERE reminder_id=$1',[healthy])).rows[0].status,'queued');
  assert.equal((await c1.query('SELECT nexo.wake_needed() w')).rows[0].w,true);
  await admin.query('DROP TRIGGER test_queue_failure ON nexo.reminder_notifications');
  await admin.query('DROP FUNCTION nexo.test_queue_failure()');
  console.log('PASS excepción de un dueño: el siguiente encola y wake_needed=true');

  // schedule() racing with pg_cron: whichever transaction wins, a subsequent tick delivers once.
  const raceDue=new Date(Date.now()+86400000);
  for(let i=0;i<12;i++) {
    const id=(await admin.query(`INSERT INTO nexo.reminders(owner_id,source,title,due_at)
      VALUES($1,'manual','Race',$2) RETURNING id`,[A,raceDue])).rows[0].id;
    await Promise.all([
      asUser(transactional(w1),A,client=>schedule(client,A,id,'Race',raceDue,[1440],'UTC',new Date(Date.now()-60000))),
      c1.query('SELECT nexo.automation_cron_queue()'),
    ]);
    await c1.query('SELECT nexo.automation_cron_queue()');
    const state=(await admin.query(`SELECT n.status,count(o.id)::int outgoing FROM nexo.reminder_notifications n
      LEFT JOIN nexo.outgoing_messages o ON o.owner_id=n.owner_id AND o.notification_key LIKE 'reminder:'||n.reminder_id||':%'
      WHERE n.reminder_id=$1 GROUP BY n.status`,[id])).rows;
    assert.deepEqual(state,[{status:'queued',outgoing:1}]);
  }
  console.log('PASS schedule() y pg_cron en paralelo: 12 avisos, uno por recordatorio');
  const sending=(await admin.query(`SELECT o.id,n.reminder_id FROM nexo.outgoing_messages o
    JOIN nexo.reminder_notifications n ON n.outgoing_id=o.id WHERE n.reminder_id=$1`,[healthy])).rows[0];
  await admin.query(`UPDATE nexo.outgoing_messages SET status='sending',send_token=gen_random_uuid(),lease_until=now()+interval '1 minute'
    WHERE id=$1`,[sending.id]);
  await asUser(transactional(w1),A,client=>cancelNotifications(client,A,sending.reminder_id,'reminder_replaced'));
  assert.equal((await admin.query('SELECT status,error_code FROM nexo.outgoing_messages WHERE id=$1',[sending.id])).rows[0].status,'unknown');
  assert.equal((await admin.query('SELECT status FROM nexo.reminder_notifications WHERE reminder_id=$1',[sending.reminder_id])).rows[0].status,'cancelled');
  assert.equal(await r1.forUser(A).outgoingStillAllowed(sending.id,
    (await admin.query('SELECT send_token FROM nexo.outgoing_messages WHERE id=$1',[sending.id])).rows[0].send_token),false);
  console.log('PASS edición de aviso sending: envío invalidado antes de la revalidación; resultado en vuelo queda incierto');
  const renamed=(await admin.query(`INSERT INTO nexo.reminders(owner_id,source,title,due_at)
    VALUES($1,'manual','Original',$2) RETURNING id`,[A,raceDue])).rows[0].id;
  await asUser(transactional(w1),A,client=>schedule(client,A,renamed,'Original',raceDue,[1440],'UTC',new Date(Date.now()-60000)));
  await c1.query('SELECT nexo.automation_cron_queue()');
  const old=(await admin.query('SELECT outgoing_id FROM nexo.reminder_notifications WHERE reminder_id=$1',[renamed])).rows[0].outgoing_id;
  await admin.query(`UPDATE nexo.outgoing_messages SET status='sending',send_token=gen_random_uuid(),lease_until=now()+interval '1 minute'
    WHERE id=$1`,[old]);
  await asUser(transactional(w1),A,client=>schedule(client,A,renamed,'Renamed',raceDue,[1440],'UTC',new Date(Date.now()-60000)));
  assert.equal((await admin.query('SELECT status FROM nexo.outgoing_messages WHERE id=$1',[old])).rows[0].status,'unknown');
  assert.equal((await admin.query('SELECT body,status FROM nexo.reminder_notifications WHERE reminder_id=$1',[renamed])).rows[0].status,'pending');
  console.log('PASS edición real de título mientras sending: aviso anterior invalidado y nuevo pendiente');

  // 3) Two runners racing for the same hourly task: it runs once.
  await admin.query(`INSERT INTO nexo.gmail_connections(owner_id,account,email,credentials,expires_at) VALUES('${A}','personal','a@example.test','x',now()+interval '1 hour')`);
  let calls=0;
  const gmail={reviewImportant:async()=>{calls++;await new Promise(r=>setTimeout(r,200));return {alerts:[],mode:'cursor'};}} as unknown as GmailService;
  const ra=new AutomationRunner(transactional(w1),{gmail}),rb=new AutomationRunner(transactional(w2),{gmail});
  await Promise.all([ra.forOwner(A),rb.forOwner(A),ra.forOwner(A),rb.forOwner(A)]);
  assert.equal(calls,1);
  console.log('PASS cuatro ejecutores simultáneos: la revisión horaria de Gmail corre una vez');

  // 4) Production 2026-11-19: with several due tasks, one claim leased all of them but ran only the first.
  await admin.query(`INSERT INTO nexo.gmail_connections(owner_id,account,email,credentials,expires_at) VALUES('${A}','university','u@example.test','x',now()+interval '1 hour')`);
  await admin.query(`UPDATE nexo.automation_runs SET next_run_at=now()-interval '1 minute',lease_until=NULL,lease_token=NULL`);
  calls=0;
  const done=await ra.forOwner(A);
  const leftover=(await admin.query(`SELECT task,lease_until IS NOT NULL leased,next_run_at<=now() due FROM nexo.automation_runs WHERE owner_id='${A}' ORDER BY task`)).rows;
  console.log('  corridas',done.join(','),'| estado',JSON.stringify(leftover));
  assert.equal(done.length,leftover.length);assert.equal(calls,leftover.length);
  assert.ok(leftover.every(r=>!r.leased&&!r.due),'quedaron tareas tomadas o vencidas');
  console.log('PASS varias revisiones vencidas en una pasada: cada una se toma y corre una vez, sin leases colgados');

  // 5) The 10:00 task and the first user message race for the same atomic daily mark.
  const zone='America/Argentina/Cordoba',day=localDay(new Date(),zone),ten=zonedInstant(day,'10:00',zone);
  const beforeTen=new Date(ten.getTime()-30*60000);
  await admin.query(`UPDATE nexo.assistant_settings SET timezone=$2,last_summary_on=NULL WHERE owner_id=$1`,[A,zone]);
  await admin.query(`UPDATE nexo.incoming_events SET payload=jsonb_set(payload,'{timestamp}',to_jsonb($2::text)) WHERE owner_id=$1`,
    [A,String(Math.floor(beforeTen.getTime()/1000))]);
  await admin.query(`DELETE FROM nexo.outgoing_messages WHERE owner_id=$1 AND notification_key LIKE 'summary:morning:%'`,[A]);
  const morning=new DailySummary(transactional(w1)),first=new DailySummary(transactional(w2));
  const [morningResult,firstResult]=await Promise.all([morning.forMorning(A,ten),first.forFirstMessage(A,ten)]);
  assert.ok((morningResult==='sent'&&firstResult===undefined)||(morningResult==='skipped'&&typeof firstResult==='string'));
  assert.equal((await admin.query(`SELECT count(*)::int n FROM nexo.assistant_settings WHERE owner_id=$1 AND last_summary_on=$2::date`,[A,day])).rows[0].n,1);
  assert.ok((await admin.query(`SELECT count(*)::int n FROM nexo.outgoing_messages WHERE owner_id=$1 AND notification_key=$2`,[A,`summary:morning:${day}`])).rows[0].n<=1);
  console.log('PASS resumen 10:00 y primer mensaje en paralelo: un solo reclamo diario, sin duplicado');
  void asUser;
} finally {
  for(const p of pools)await p.end().catch(()=>undefined);
  if(started)run('pg_ctl',['-D',data,'-m','fast','-w','stop']);
}
