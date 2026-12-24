// Disposable local cluster only. Does not read .env or connect to an existing database.
import { mkdtempSync,readFileSync,readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { createServer } from 'node:net';
import assert from 'node:assert/strict';
import pg from 'pg';
import { createHash } from 'node:crypto';
import { transactional,asUser,assertRuntimeRole } from '../src/providers/database.js';
import { EventRepository } from '../src/repositories/events.js';
import { UsageService } from '../src/services/usage.js';
import { UserAdministration } from '../src/services/users.js';
import { OwnershipMigration } from '../src/migrations/ownership.js';
import { historicalFixture } from '../tests/helpers/legacy.js';
import { readConfig } from '../src/config.js';
import { tick } from '../src/tasks/worker.js';
import { ProviderError } from '../src/providers/errors.js';
import { verifyStage34Local } from './verify-stage34-local.js';
const bin=process.env.NEXO_TEST_PG_BIN??(process.platform==='win32'?'C:/Program Files/PostgreSQL/18/bin':'/usr/lib/postgresql/18/bin');
const dir=mkdtempSync(join(tmpdir(),'nexo-postgres-test-'));
const data=join(dir,'data');
const extension=process.platform==='win32'?'.exe':'';
function run(name:string,args:string[]) {return execFileSync(join(bin,name+extension),args,{windowsHide:true,stdio:'ignore',timeout:30000});}
const probe=createServer();await new Promise<void>(resolve=>probe.listen(0,'127.0.0.1',resolve));
const port=(probe.address() as {port:number}).port;await new Promise<void>(resolve=>probe.close(()=>resolve()));
let started=false;
const bootstrap=new pg.Pool({host:'127.0.0.1',port,user:'postgres',database:'postgres',max:1});
const db=new pg.Pool({host:'127.0.0.1',port,user:'postgres',database:'nexo_test',max:3});
const migrationDb=new pg.Pool({host:'127.0.0.1',port,user:'nexo_migration_admin',database:'nexo_test',max:1});
try {
  run('initdb',['-D',data,'-U','postgres','--auth=trust','--encoding=UTF8','--no-locale']);
  started=true;
  run('pg_ctl',['-D',data,'-l',join(dir,'server.log'),'-o',`-p ${port} -h 127.0.0.1`,'-w','start']);
  console.log(`PostgreSQL ${(await bootstrap.query('SHOW server_version')).rows[0].server_version as string}`);
  await bootstrap.query('CREATE ROLE nexo_migration_admin LOGIN CREATEROLE NOSUPERUSER NOBYPASSRLS');
  await bootstrap.query('CREATE DATABASE nexo_regression OWNER nexo_migration_admin');
  await bootstrap.query('CREATE DATABASE nexo_test OWNER nexo_migration_admin');
  const files=readdirSync(new URL('../supabase/migrations/',import.meta.url)).filter(f=>f.endsWith('.sql')).sort();
  const regression=new pg.Pool({host:'127.0.0.1',port,user:'nexo_migration_admin',database:'nexo_regression',max:1});
  try {
    for(const file of files.slice(0,3))await regression.query(readFileSync(new URL(`../supabase/migrations/${file}`,import.meta.url),'utf8'));
    const original=readFileSync(new URL('../tests/fixtures/authorization-before-acceptance-fix.sql',import.meta.url),'utf8');
    await assert.rejects(transactional(regression).transaction(client=>client.query(original)),
      (error:unknown)=>error instanceof Error&&'code' in error&&error.code==='42501'&&error.message.includes('must be able to SET ROLE "nexo_router"'));
    await assert.rejects(transactional(regression).transaction(async client=>{
      await client.query('CREATE ROLE nexo_transfer_probe NOLOGIN');
      await client.query('GRANT nexo_transfer_probe TO CURRENT_USER');
      await client.query("CREATE FUNCTION nexo.transfer_probe() RETURNS integer LANGUAGE sql AS 'SELECT 1'");
      await client.query('ALTER FUNCTION nexo.transfer_probe() OWNER TO nexo_transfer_probe');
    }),(error:unknown)=>error instanceof Error&&'code' in error&&error.code==='42501'&&error.message.includes('permission denied for schema nexo'));
    console.log('PASS regression: original authorization SQL reproduces 42501 SET ROLE; independent CREATE precondition reproduces 42501');
  } finally {await regression.end();}
  const executor=(await migrationDb.query('SELECT rolsuper,rolbypassrls,rolcreaterole FROM pg_roles WHERE rolname=current_user')).rows[0];
  assert.equal(executor.rolsuper,false);assert.equal(executor.rolbypassrls,false);assert.equal(executor.rolcreaterole,true);
  await migrationDb.query('CREATE SCHEMA nexo_test;CREATE TABLE nexo_test.migrations(file text PRIMARY KEY,checksum text NOT NULL)');
  for(let pass=0;pass<2;pass++)for(const file of files) {
    const sql=readFileSync(new URL(`../supabase/migrations/${file}`,import.meta.url),'utf8');
    const checksum=createHash('sha256').update(sql).digest('hex');
    const applied=(await db.query('SELECT checksum FROM nexo_test.migrations WHERE file=$1',[file])).rows[0];
    if(applied) {assert.equal(applied.checksum,checksum);continue;}
    await transactional(migrationDb).transaction(async client=>{
      await client.query(sql);await client.query('INSERT INTO nexo_test.migrations VALUES($1,$2)',[file,checksum]);
    });
  }
  assert.equal((await db.query('SELECT count(*)::int AS n FROM nexo_test.migrations')).rows[0].n,files.length);
  const temporaryRights=(await migrationDb.query(`SELECT has_schema_privilege('nexo_router','nexo','CREATE') AS router_create,
    has_schema_privilege('nexo_meter','nexo','CREATE') AS meter_create,
    pg_has_role(current_user,'nexo_router','SET') AS router_set,pg_has_role(current_user,'nexo_meter','SET') AS meter_set,
    pg_has_role(current_user,'nexo_router','USAGE') AS router_inherit,pg_has_role(current_user,'nexo_meter','USAGE') AS meter_inherit`)).rows[0];
  assert.ok(Object.values(temporaryRights).every(value=>value===false));
  const owners=(await db.query(`SELECT p.proname,r.rolname,r.rolsuper,r.rolbypassrls,r.rolcanlogin FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
    JOIN pg_roles r ON r.oid=p.proowner WHERE n.nspname='nexo' AND p.prosecdef ORDER BY p.proname`)).rows;
  // Inventory of every SECURITY DEFINER function (stages 1.5–8, updated in stage 9 · T-027): each one is owned by a
  // restricted, non-login role — never by a superuser, a BYPASSRLS role or the role Render logs in with.
  const router='nexo_router',meter='nexo_meter';
  assert.deepEqual(owners.map(o=>({proname:o.proname,rolname:o.rolname})),[
    {proname:'automation_owners',rolname:router},{proname:'calendar_oauth_owner',rolname:router},{proname:'gmail_oauth_owner',rolname:router},
    {proname:'meta_budget_status',rolname:meter},{proname:'meta_exhaust',rolname:meter},{proname:'pending_owners',rolname:router},
    {proname:'reconcile_meta_charge',rolname:meter},{proname:'reserve_meta_message',rolname:meter},{proname:'reserve_transport_budget',rolname:meter},
    {proname:'reserve_usage',rolname:meter},{proname:'resolve_identity',rolname:router},{proname:'update_meta_limits',rolname:meter},
    {proname:'wake_needed',rolname:router}]);
  for(const o of owners)assert.deepEqual([o.rolsuper,o.rolbypassrls,o.rolcanlogin],[false,false,false],`${o.proname} owner must be restricted`);
  assert.equal((await db.query('select count(*)::int as n from nexo.users')).rows[0].n,0);
  await db.query('CREATE ROLE anon NOLOGIN;CREATE ROLE authenticated NOLOGIN');
  assert.equal((await db.query("SELECT has_schema_privilege('anon','nexo','USAGE') OR has_schema_privilege('authenticated','nexo','USAGE') AS exposed")).rows[0].exposed,false);
  const publicFunctions=await db.query(`SELECT p.oid FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
    WHERE n.nspname='nexo' AND p.prosecdef AND EXISTS(SELECT 1 FROM aclexplode(p.proacl) a WHERE a.grantee=0 AND a.privilege_type='EXECUTE')`);
  assert.equal(publicFunctions.rows.length,0);
  console.log('PASS migrations: all applied by NOSUPERUSER/NOBYPASSRLS administrator; checksum replay; correct owners; temporary CREATE/SET/inheritance removed');
  const a='00000000-0000-4000-8000-000000000001',b='00000000-0000-4000-8000-000000000002';
  await db.query(`INSERT INTO nexo.users(id,display_name) VALUES($1,'A'),($2,'B')`,[a,b]);
  await db.query(`INSERT INTO nexo.channel_connections(channel,external_account_id,external_endpoint_id,status) VALUES('whatsapp','100','200','active')`);
  await db.query(`INSERT INTO nexo.channel_identities(owner_id,connection_id,external_subject,verified_at)
    SELECT $1::uuid,id,'123456789',now() FROM nexo.channel_connections UNION ALL SELECT $2::uuid,id,'987654321',now() FROM nexo.channel_connections`,[a,b]);
  await db.query('CREATE ROLE nexo_test_login LOGIN IN ROLE nexo_runtime');
  const restricted=new pg.Pool({host:'127.0.0.1',port,user:'nexo_test_login',database:'nexo_test',max:2});
  try {
    const runtime=transactional(restricted),root=new EventRepository(runtime);
    await assertRuntimeRole(restricted);await assert.rejects(assertRuntimeRole(db),/restricted_runtime_role_required/);
    await db.query('GRANT nexo_operator TO nexo_test_login');
    await assert.rejects(assertRuntimeRole(restricted),/restricted_runtime_role_required/);
    await db.query('REVOKE nexo_operator FROM nexo_test_login');
    const event=(id:string,from:string)=>({id,accountId:'100',phoneId:'200',payload:{id,from,type:'text',text:{body:'private'},timestamp:String(Math.floor(Date.now()/1000))}});
    await root.accept([event('a','123456789'),event('b','987654321')]);
    assert.equal((await restricted.query('select * from nexo.incoming_events')).rows.length,0);
    const [ja,jb]=await Promise.all([root.forUser(a).claim(),root.forUser(b).claim()]);
    assert.equal(ja?.owner_id,a);assert.equal(jb?.owner_id,b);
    await root.forUser(a).processed(jb!.id,jb!.lease_token,'wrong','wrong');
    assert.equal((await db.query('select * from nexo.outgoing_messages')).rows.length,0);
    await Promise.all([root.forUser(a).processed(ja!.id,ja!.lease_token,'a','a'),root.forUser(b).processed(jb!.id,jb!.lease_token,'b','b')]);
    for(let i=0;i<6;i++)await Promise.all([a,b].map(owner=>asUser(runtime,owner,async client=>{
      const rows=await client.query('select owner_id from nexo.incoming_events');
      assert.deepEqual(rows.rows,[{owner_id:owner}]);
    })));
    await assert.rejects(asUser(runtime,a,async client=>{await client.query('select 1');throw new Error('rollback-fixture');}));
    assert.equal((await restricted.query('select * from nexo.incoming_events')).rows.length,0);
    console.log('PASS PostgreSQL restricted role: concurrent owner claims, cross-owner denial, pool reuse and rollback');
    await db.query(`INSERT INTO nexo.usage_budgets(owner_id,metric,unit,limit_amount)
      SELECT owner_id,'transcription_calls','calls',1 FROM (VALUES(NULL::uuid),($1::uuid),($2::uuid)) AS owners(owner_id)`,[a,b]);
    const reservations=await Promise.all([a,b].map(owner=>new UsageService(runtime,owner).reserve(owner,1,'transcription_calls','calls',1)));
    assert.equal(reservations.filter(Boolean).length,1);
    const amounts=(await db.query("select allocated_amount from nexo.usage_budgets where owner_id is null")).rows;
    assert.deepEqual(amounts,[{allocated_amount:'1'}]);
    const winner=reservations[0]?a:b;
    assert.equal(await new UsageService(runtime,winner).reserve(winner,1,'transcription_calls','calls',1),true);
    console.log('PASS PostgreSQL quota contention: one winner at global cap, duplicate reservation is idempotent');
    await db.query("INSERT INTO nexo.send_budgets(phone_number_id,currency,limit_micros) VALUES('200','USD',100)");
    const denial=(sql:string)=>assert.rejects(asUser(runtime,a,client=>client.query(sql)),
      (error:unknown)=>error instanceof Error&&'code' in error&&error.code==='42501');
    await denial("UPDATE nexo.send_budgets SET limit_micros=999999");
    await denial("UPDATE nexo.send_budgets SET reserved_micros=0");
    await denial("UPDATE nexo.send_budgets SET currency='ARS'");
    await denial("UPDATE nexo.send_budgets SET phone_number_id='999'");
    await denial("INSERT INTO nexo.send_budgets(phone_number_id,currency,limit_micros) VALUES('999','USD',999999)");
    await db.query(`INSERT INTO nexo.usage_budgets(owner_id,metric,unit,limit_amount)
      SELECT owner_id,'whatsapp_cost','USD',10 FROM (VALUES(NULL::uuid),($1::uuid),($2::uuid)) AS owners(owner_id)`,[a,b]);
    const config=readConfig({CHANNEL_MODE:'local',DATABASE_URL:'postgres://test:test@localhost/test',META_WABA_ID:'100',META_PHONE_NUMBER_ID:'200',
      META_ACCESS_TOKEN:'fake',META_GRAPH_VERSION:'v99.0',WHATSAPP_SEND_ENABLED:'true',WHATSAPP_BUDGET_MICROS:'100',
      WHATSAPP_SERVICE_MAX_COST_MICROS:'10',WHATSAPP_BUDGET_CURRENCY:'USD',WHATSAPP_PRICING_VALID_UNTIL:'2099-01-01T00:00:00Z',
      WHATSAPP_PRICING_SOURCE:'https://developers.facebook.com/docs/whatsapp/pricing/'});
    const outgoing=await Promise.all([a,b].map(owner=>root.forUser(owner).claimOutgoing(config)));
    const claimed=outgoing.filter(row=>row!==undefined);assert.equal(claimed.length,1);
    const out=claimed[0]!;const sender=root.forUser(String(out.owner_id));
    assert.equal(await sender.outgoingStillAllowed(out.id,out.send_token),true);
    await sender.outgoingAccepted(out.id,'wamid.local.sql',out.send_token);
    await root.recordStatuses([{id:'wamid.local.sql',recipient_id:String(out.recipient),status:'sent',timestamp:String(Math.floor(Date.now()/1000))}],config);
    assert.equal((await db.query('SELECT count(*)::int AS n FROM nexo.delivery_events')).rows[0].n,1);
    assert.equal((await db.query('SELECT reserved_micros FROM nexo.send_budgets')).rows[0].reserved_micros,'10');
    console.log('PASS PostgreSQL outbox: concurrent global/user allocation, preserved transport ledger and callback correlation SQL (no provider requests)');
    await db.query('CREATE ROLE nexo_test_operator LOGIN IN ROLE nexo_operator');
    const operators=new pg.Pool({host:'127.0.0.1',port,user:'nexo_test_operator',database:'nexo_test',max:2});
    try {
      const admin=new UserAdministration(transactional(operators));
      await assert.rejects(new UserAdministration(runtime).setTransportBudget('200','USD',999999),/operator_required/);
      await admin.setTransportBudget('200','USD',150);
      assert.deepEqual((await db.query('SELECT limit_micros,reserved_micros FROM nexo.send_budgets')).rows,[{limit_micros:'150',reserved_micros:'10'}]);
      await assert.rejects(operators.query('UPDATE nexo.send_budgets SET reserved_micros=0'));
      console.log('PASS legacy budget permissions: runtime mutations denied; operator changes only limit; legitimate reservations preserve balances');
      const connection=(await db.query('select id from nexo.channel_connections')).rows[0].id as string;
      const invitation=await admin.invite({displayName:'Invited',connectionId:connection,subject:'111111111',expiresAt:new Date(Date.now()+3600000).toISOString()});
      const accepted=await Promise.allSettled([admin.accept(invitation.token,'local-proof'),admin.accept(invitation.token,'local-proof')]);
      assert.equal(accepted.filter(r=>r.status==='fulfilled').length,1);
      await assert.rejects(operators.query('select body from nexo.outgoing_messages'));
      await assert.rejects(new UserAdministration(runtime).deactivate(b));
      await admin.deactivate(b);
      await assert.rejects(root.forUser(b).conversations(),/user_unavailable/);
      assert.equal((await db.query('select count(*)::int as n from nexo.incoming_events where owner_id=$1',[b])).rows[0].n,1);
      console.log('PASS PostgreSQL onboarding: concurrent single-use invitation, operator privacy and deactivation without data loss');
    } finally {await operators.end();}
    await db.query('CREATE ROLE nexo_test_migrator LOGIN IN ROLE nexo_migrator');
    const migrators=new pg.Pool({host:'127.0.0.1',port,user:'nexo_test_migrator',database:'nexo_test',max:1});
    try {
      const fixture=await historicalFixture(transactional(db));
      const identity=(await db.query('SELECT id FROM nexo.channel_identities WHERE owner_id=$1',[a])).rows[0].id as string;
      const migration=new OwnershipMigration(transactional(migrators));
      const plan={runId:'00000000-0000-4000-8000-000000000400',ownerId:a,identityId:identity,eventIds:[fixture.event]};
      assert.equal((await migration.apply(plan)).status,'dry_run');
      assert.equal((await migration.apply(plan,true)).status,'applied');
      assert.equal((await migration.apply(plan,true)).status,'already_applied');
      assert.equal((await migration.revert(plan.runId,true)).status,'reverted');
      assert.equal((await migration.apply(plan,true)).status,'applied');
      await assert.rejects(migration.apply({...plan,runId:'00000000-0000-4000-8000-000000000401',eventIds:[fixture.ambiguous]},true),/ownership_not_proven/);
      console.log('PASS PostgreSQL migration role: dry-run, idempotence, ownership rollback/reapply and ambiguous history quarantine');
    } finally {await migrators.end();}
    // The two-user worker scenario is repeatable in this command, with no provider I/O.
    const c='00000000-0000-4000-8000-000000000011',d='00000000-0000-4000-8000-000000000012';
    await db.query("INSERT INTO nexo.users(id,display_name) VALUES($1,'C'),($2,'D')",[c,d]);
    await db.query('INSERT INTO nexo.assistant_settings(owner_id,transcription_enabled) VALUES($1,true),($2,true)',[c,d]);
    await db.query(`INSERT INTO nexo.channel_identities(owner_id,connection_id,external_subject,verified_at)
      SELECT $1::uuid,id,'111111112',now() FROM nexo.channel_connections UNION ALL SELECT $2::uuid,id,'111111113',now() FROM nexo.channel_connections`,[c,d]);
    const admin=new UserAdministration(transactional(db));
    await admin.setBudget(null,'transcription_calls','calls',10);await admin.setBudget(null,'whatsapp_cost','USD',100);
    for(const owner of [c,d]) {await admin.setBudget(owner,'transcription_calls','calls',10);await admin.setBudget(owner,'whatsapp_cost','USD',100);}
    const globalBefore=Number((await db.query("SELECT allocated_amount FROM nexo.usage_budgets WHERE owner_id IS NULL AND metric='whatsapp_cost'")).rows[0].allocated_amount);
    const transportBefore=Number((await db.query("SELECT reserved_micros FROM nexo.send_budgets WHERE phone_number_id='200' AND currency='USD'")).rows[0].reserved_micros);
    const scenario=new EventRepository(runtime),sent:{to:string;body:string;correlation:string}[]=[];
    let failOnce=true,downloads=0,transcriptions=0;
    const services={config:{...config,TRANSCRIPTION_PROVIDER:'gemini' as const},transport:{
      sendText:async(to:string,body:string,correlation:string)=>{
        sent.push({to,body,correlation});if(to==='111111112'&&failOnce){failOnce=false;throw new ProviderError('simulated_rate_limit',true);}
        return `wamid.scenario.${correlation}`;
      },downloadAudio:async()=>{downloads++;return {bytes:Buffer.from('synthetic audio'),mime:'audio/ogg'};},
    },transcriber:{transcribe:async()=>{transcriptions++;return 'private D transcription';}}};
    const inputs=[event('scenario-c','111111112'),{...event('scenario-d','111111113'),payload:{id:'scenario-d',from:'111111113',type:'audio',audio:{id:'300',mime_type:'audio/ogg'},timestamp:String(Math.floor(Date.now()/1000))}}];
    await scenario.accept(inputs);await scenario.accept(inputs);
    assert.equal((await db.query('SELECT count(*)::int AS n FROM nexo.incoming_events WHERE owner_id=ANY($1::uuid[])',[[c,d]])).rows[0].n,2);
    await tick(scenario.forUser(c),services);await tick(scenario.forUser(d),services);
    await db.query("UPDATE nexo.outgoing_messages SET available_at=now()-interval '1 second' WHERE owner_id=$1 AND status='pending'",[c]);
    await tick(scenario.forUser(c),services);
    assert.equal(sent.length,3);assert.equal(downloads,1);assert.equal(transcriptions,1);assert.equal(sent[0]!.correlation,sent[2]!.correlation);
    assert.ok(!sent[0]!.body.includes('private D'));assert.ok(sent[1]!.body.includes('private D'));
    const conv=(await scenario.forUser(d).conversations())[0]!;
    assert.equal((await scenario.forUser(c).messages(String(conv.id))).length,0);
    await admin.deactivate(d);await scenario.accept([event('scenario-disabled','111111113')]);
    await tick(scenario.forUser(d),services);assert.equal(sent.length,3);
    assert.equal((await db.query("SELECT count(*)::int AS n FROM nexo.incoming_events WHERE provider_id='scenario-disabled'")).rows[0].n,0);
    assert.deepEqual((await db.query('SELECT owner_id,status,attempts FROM nexo.outgoing_messages WHERE owner_id=ANY($1::uuid[]) ORDER BY owner_id',[[c,d]])).rows,
      [{owner_id:c,status:'accepted',attempts:2},{owner_id:d,status:'accepted',attempts:1}]);
    assert.deepEqual((await db.query("SELECT owner_id,allocated_amount FROM nexo.usage_budgets WHERE owner_id=ANY($1::uuid[]) AND metric='whatsapp_cost' ORDER BY owner_id",[[c,d]])).rows,
      [{owner_id:c,allocated_amount:'20'},{owner_id:d,allocated_amount:'10'}]);
    assert.equal(Number((await db.query("SELECT allocated_amount FROM nexo.usage_budgets WHERE owner_id IS NULL AND metric='whatsapp_cost'")).rows[0].allocated_amount)-globalBefore,30);
    assert.equal(Number((await db.query("SELECT reserved_micros FROM nexo.send_budgets WHERE phone_number_id='200' AND currency='USD'")).rows[0].reserved_micros)-transportBefore,30);
    console.log('PASS two-user worker flow: text/audio, duplicate ingress, one retry, isolated replies/queries, correct allocations and disabled ingress');
    // Diagnostics use the existing column and the same restricted owner context.
    await scenario.accept([{...event('scenario-diagnostic','111111112'),payload:{id:'scenario-diagnostic',from:'111111112',type:'audio',audio:{id:'302',mime_type:'audio/ogg'},timestamp:String(Math.floor(Date.now()/1000))}}]);
    const diagnosticBuffers:Buffer[]=[];let diagnosticAttempts=0;
    const diagnosticServices={...services,transport:{...services.transport,downloadAudio:async()=>{
      const bytes=Buffer.from('synthetic diagnostic audio');diagnosticBuffers.push(bytes);return {bytes,mime:'audio/ogg'};
    }},transcriber:{transcribe:async()=>{
      if(++diagnosticAttempts===1)throw new ProviderError('transcription_rejected',true,false,7);
      return 'synthetic recovered transcript';
    }}};
    await tick(scenario.forUser(c),diagnosticServices);
    const diagnosticQuery=`SELECT j.status,j.attempts,j.error_code,extract(epoch FROM j.available_at-now())::float8 AS wait
      FROM nexo.jobs j JOIN nexo.incoming_events e ON e.id=j.event_id WHERE e.provider_id='scenario-diagnostic'`;
    const diagnostic=(await db.query(diagnosticQuery)).rows[0];
    assert.equal(diagnostic.status,'pending');assert.equal(diagnostic.error_code,'transcription:retryable:transcription_rejected');assert.ok(diagnostic.wait>5);
    await db.query("UPDATE nexo.jobs j SET available_at=now()-interval '1 second' FROM nexo.incoming_events e WHERE e.id=j.event_id AND e.provider_id='scenario-diagnostic'");
    await tick(scenario.forUser(c),diagnosticServices);
    const recovered=(await db.query(diagnosticQuery)).rows[0];
    assert.equal(recovered.status,'done');assert.equal(recovered.attempts,2);assert.equal(recovered.error_code,diagnostic.error_code);
    assert.equal(diagnosticAttempts,2);assert.ok(diagnosticBuffers.every(bytes=>bytes.every(value=>value===0)));
    console.log('PASS PostgreSQL audio diagnostics: restricted owner writes, Retry-After, retained failure after recovery and cleared buffers');
    await verifyStage34Local(transactional(db),runtime);
  } finally {await restricted.end();}
} finally {
  await db.end();await migrationDb.end();await bootstrap.end();if(started)run('pg_ctl',['-D',data,'-m','fast','-w','stop']);
  // Keep logs in OS temp for diagnostics; never recursively delete a computed directory.
}
