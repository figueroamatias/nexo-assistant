import { PGlite } from '@electric-sql/pglite';
import { afterAll,beforeAll,expect,it,vi } from 'vitest';
import { adapter,migrate,ownerA,ownerB,seed } from './helpers/database.js';
import { input } from './helpers/transport.js';
import { EventRepository } from '../src/repositories/events.js';
import { AutomationRunner } from '../src/automations/runner.js';
import type { GmailService } from '../src/gmail/service.js';
import { safeLogRecord,stdoutSafeLog } from '../src/logging.js';
import { stage9Diagnostics } from '../src/observability.js';
import { readConfig } from '../src/config.js';
import { buildApp } from '../src/routes/app.js';

it('drops personal fields and arbitrary values, preserving only operational enums and counters',()=>{
  const privateValues=['+5491112345678','private@example.test','SYNTHETIC PRIVATE MESSAGE','synthetic_token_ABCDEFGHIJKLMN'];
  const record={code:'automation_failed',task:'calendar',failures:3,phone:privateValues[0],email:privateValues[1],text:privateValues[2],token:privateValues[3],
    error:privateValues[3],fields:['title',privateValues[1]],skipped:{read:2,private:privateValues[2]},nested:{body:privateValues[2]}};
  const write=vi.spyOn(process.stdout,'write').mockImplementation(()=>true);
  try {
    stdoutSafeLog(record);
    const logged=String(write.mock.calls[0]![0]);
    for(const value of privateValues)expect(logged).not.toContain(value);
    expect(safeLogRecord(record)).toEqual({code:'automation_failed',task:'calendar',failures:3,error:'unknown',fields:['title'],skipped:{read:2}});
  } finally {write.mockRestore();}
});
it('keeps real WhatsApp failure alerts off by default and requires an explicit administrator when enabled',()=>{
  const config=readConfig({DATABASE_URL:'postgres://synthetic:synthetic@localhost/nexo'});
  expect(config.AUTOMATION_FAILURE_ALERTS_ENABLED).toBe(false);
  expect(config.AUTOMATION_FAILURE_THRESHOLD).toBe(3);
  expect(()=>readConfig({DATABASE_URL:'postgres://synthetic:synthetic@localhost/nexo',AUTOMATION_FAILURE_ALERTS_ENABLED:'true'})).toThrow('failure alerts require an administrator');
});
it('also filters Fastify/Pino message arguments, interpolation and serialized request/error details',async()=>{
  const lines:string[]=[];
  const app=buildApp(readConfig({DATABASE_URL:'postgres://synthetic:synthetic@localhost/nexo'}),{} as EventRepository,{stream:{write:line=>{lines.push(line);}}});
  try {
    app.log.info({code:'automation_failed',phone:'+5491112345678',email:'private@example.test',body:'SYNTHETIC PRIVATE MESSAGE'},'synthetic_token_ABCDEFGHIJKLMN');
    app.log.error(new Error('synthetic private provider message'));
    app.log.warn('private@example.test %s','SYNTHETIC PRIVATE MESSAGE');
    app.log.child({token:'synthetic_token_ABCDEFGHIJKLMN'}).info({code:'worker_retry'});
    const output=lines.join('');
    for(const value of ['+5491112345678','private@example.test','SYNTHETIC PRIVATE MESSAGE','synthetic_token_ABCDEFGHIJKLMN','synthetic private provider message'])expect(output).not.toContain(value);
    expect(JSON.parse(lines[0]!).code).toBe('automation_failed');
  } finally {await app.close();}
});

let pg:PGlite;
beforeAll(async()=>{pg=new PGlite();await migrate(pg);await seed(pg);},60000);
afterAll(async()=>{await pg?.close();});
it('emits one failure signal per streak, survives a runner restart and only queues approved alerts inside the admin window',async()=>{
  const db=adapter(pg);const repo=new EventRepository(db);const log=vi.fn();
  await pg.exec(`INSERT INTO nexo.gmail_connections(owner_id,account,email,credentials,expires_at)
    VALUES('${ownerA}','personal','synthetic@example.test','synthetic',now()+interval '1 hour');
    UPDATE nexo.meta_budget_policy SET admin_owner_id='${ownerB}'`);
  let failing=true;
  const gmail={reviewImportant:vi.fn(async()=>{if(failing)throw new Error('reconnect');return {alerts:[],mode:'cursor',seen:0,skipped:{}};})} as unknown as GmailService;
  const due=()=>pg.exec('UPDATE nexo.automation_runs SET next_run_at=now()-interval \'1 second\'');
  const run=async(options:{alertsEnabled?:boolean;adminOwnerId?:string}={})=>{
    await due();return new AutomationRunner(db,{gmail},log,{failureThreshold:3,...options}).forOwner(ownerA);
  };
  await run();await run();await run();await run();await run();
  expect(log.mock.calls.filter(([r])=>r.code==='automation_failed')).toHaveLength(1);
  expect((await pg.query("SELECT id FROM nexo.outgoing_messages WHERE notification_key LIKE 'automation:%'")).rows).toHaveLength(0);
  failing=false;await run();
  const state=(await pg.query<Record<string,unknown>>('SELECT last_success_at,last_failure_at,last_error,failures FROM nexo.automation_runs')).rows[0]!;
  expect(state.last_success_at).not.toBeNull();expect(state.last_failure_at).not.toBeNull();expect(state.last_error).toBe('reconnect');expect(state.failures).toBe(0);
  failing=true;
  // Consent flag alone cannot enqueue outside the administrator's 24 h window.
  for(let i=0;i<4;i++)await run({alertsEnabled:true,adminOwnerId:ownerB});
  expect(log.mock.calls.filter(([r])=>r.code==='automation_failed')).toHaveLength(2);
  expect((await pg.query("SELECT id FROM nexo.outgoing_messages WHERE notification_key LIKE 'automation:%'")).rows).toHaveLength(0);
  failing=false;await run();failing=true;
  await repo.accept([input('synthetic-admin-window','987654321','text')]);
  for(let i=0;i<5;i++)await run({alertsEnabled:true,adminOwnerId:ownerB});
  const alerts=(await pg.query<{owner_id:string;expires_at:Date}>("SELECT owner_id,expires_at FROM nexo.outgoing_messages WHERE notification_key LIKE 'automation:%'")).rows;
  expect(alerts).toHaveLength(1);expect(alerts[0]!.owner_id).toBe(ownerB);expect(new Date(alerts[0]!.expires_at).getTime()).toBeGreaterThan(Date.now());
  expect(log.mock.calls.filter(([r])=>r.code==='automation_failed')).toHaveLength(3);
  // A configured UUID that is not the policy administrator is rejected too.
  failing=false;await run();failing=true;
  for(let i=0;i<3;i++)await run({alertsEnabled:true,adminOwnerId:ownerA});
  expect((await pg.query("SELECT id FROM nexo.outgoing_messages WHERE notification_key LIKE 'automation:%'")).rows).toHaveLength(1);
},60000);
it('reports all diagnostic sections in a read-only transaction without personal data or provider payloads',async()=>{
  await pg.exec(`CREATE SCHEMA cron;CREATE TABLE cron.job(jobid bigint,jobname text);CREATE TABLE cron.job_run_details(jobid bigint,runid bigint,start_time timestamptz,end_time timestamptz,status text,return_message text);
    INSERT INTO cron.job VALUES(1,'nexo-automation-tick');INSERT INTO cron.job_run_details VALUES(1,1,now(),now(),'succeeded','synthetic private cron detail');
    CREATE SCHEMA net;CREATE TABLE net._http_response(id bigint,status_code int,timed_out boolean,created timestamptz,content text);
    INSERT INTO net._http_response VALUES(1,202,false,now(),'synthetic private response body');
    INSERT INTO nexo.meta_periods(phone_number_id,period,free_used,paid_reserved_micros)
      SELECT '200',nexo.meta_period(billing_timezone),5,0 FROM nexo.meta_budget_policy;
    INSERT INTO nexo.usage_reservations(owner_id,operation_key,attempt,metric,unit,quantity,outcome)
      VALUES('${ownerA}','synthetic-diagnostic',1,'llm_tokens','tokens',9000,'confirmed')`);
  const report=await stage9Diagnostics(adapter(pg));const serialized=JSON.stringify(report);
  expect(Object.keys(report)).toEqual(['scope','cron','wakes','notifications','monthly','gemini','hourly']);
  expect(report.cron.runs).toHaveLength(1);expect(report.wakes.responses).toHaveLength(1);
  expect(report.notifications).toContainEqual({status:'pending',count:1});expect(report.monthly[0]!.free_used).toBe(5);
  expect(report.gemini.monthly).toContainEqual({metric:'llm_tokens',outcome:'confirmed',quantity:9000});expect(report.hourly).toHaveLength(1);
  for(const secret of [ownerA,ownerB,'synthetic@example.test','987654321','synthetic private cron detail','synthetic private response body'])expect(serialized).not.toContain(secret);
  // The report actively requests read-only mode, so an injected accidental write fails and rolls back.
  const db=adapter(pg);let readOnly=false;
  await expect(stage9Diagnostics({...db,transaction:fn=>db.transaction(client=>fn({query:async(sql,values)=>{
    if(sql==='SET TRANSACTION READ ONLY') {readOnly=true;return client.query(sql,values);}
    if(readOnly)await client.query("INSERT INTO nexo.users(display_name) VALUES('should not persist')");
    return client.query(sql,values);
  }}))})).rejects.toThrow(/read.only/i);
  expect((await pg.query("SELECT id FROM nexo.users WHERE display_name='should not persist'")).rows).toHaveLength(0);
},60000);
