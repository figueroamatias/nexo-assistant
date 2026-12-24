// Backup/restore check (stage 9, T-028). NEVER restores into production: the target is always a new local cluster in a
// temporary directory, which is stopped and deleted at the end.
//   npm run restore-check -- synthetic
//       local source with every migration and sample rows → pg_dump → restore into a second local cluster → compare.
//   npm run restore-check -- snapshot --url <connection> --out <reference.json>
//       read-only (BEGIN READ ONLY) inventory of a source: row counts per nexo table, RLS, functions, policies, roles.
//   npm run restore-check -- check --dump <file.dump> --reference <reference.json>
//       restores the dump into a new local cluster and compares it with the reference.
// Prints counts and names only — never row contents or credentials.
import { execFileSync } from 'node:child_process';
import { mkdtempSync,readFileSync,readdirSync,rmSync,writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';

const bin=process.env.NEXO_TEST_PG_BIN??(process.platform==='win32'?'C:/Program Files/PostgreSQL/18/bin':'/usr/lib/postgresql/18/bin');
const ext=process.platform==='win32'?'.exe':'';
// pg_ctl starts a server that inherits stdio: it must not get pipes, or the call never returns.
const tool=(name:string,args:string[],env:NodeJS.ProcessEnv={})=>String(execFileSync(join(bin,name+ext),args,{windowsHide:true,stdio:name==='pg_ctl'?'ignore':['ignore','pipe','pipe'],timeout:300000,env:{...process.env,...env}})??'');

export interface Snapshot {
  tables:Record<string,number>;
  rls:Record<string,{enabled:boolean;forced:boolean}>;
  functions:string[];        // name|secdef|owner
  policies:string[];         // table|policy
  roles:string[];            // nexo* and roles granted on nexo objects
  encrypted:Record<string,{rows:number;base64:number}>;
}
export async function snapshot(client:pg.Client):Promise<Snapshot> {
  await client.query('BEGIN READ ONLY');
  try {
    const names=(await client.query<{t:string}>("SELECT c.relname t FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='nexo' AND c.relkind='r' ORDER BY 1")).rows.map(r=>r.t);
    const tables:Record<string,number>={};
    for(const t of names)tables[t]=Number((await client.query(`SELECT count(*)::int n FROM nexo."${t}"`)).rows[0].n);
    const rls=Object.fromEntries((await client.query<{t:string;e:boolean;f:boolean}>("SELECT c.relname t,c.relrowsecurity e,c.relforcerowsecurity f FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='nexo' AND c.relkind='r' ORDER BY 1")).rows.map(r=>[r.t,{enabled:r.e,forced:r.f}]));
    const functions=(await client.query<{x:string}>("SELECT p.proname||'|'||p.prosecdef||'|'||r.rolname x FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace JOIN pg_roles r ON r.oid=p.proowner WHERE n.nspname='nexo' ORDER BY 1")).rows.map(r=>r.x);
    const policies=(await client.query<{x:string}>("SELECT tablename||'|'||policyname x FROM pg_policies WHERE schemaname='nexo' ORDER BY 1")).rows.map(r=>r.x);
    const roles=(await client.query<{r:string}>("SELECT DISTINCT grantee r FROM information_schema.role_table_grants WHERE table_schema='nexo' UNION SELECT rolname FROM pg_roles WHERE rolname LIKE 'nexo%' ORDER BY 1")).rows.map(r=>r.r);
    const encrypted:Record<string,{rows:number;base64:number}>={};
    for(const t of ['calendar_connections','gmail_connections','notes_connections'])if(names.includes(t)) {
      const r=(await client.query(`SELECT count(*)::int rows,count(*) FILTER (WHERE credentials ~ '^[A-Za-z0-9+/]+={0,2}$' AND credentials !~ 'refresh|access|token')::int base64 FROM nexo."${t}"`)).rows[0];
      encrypted[t]={rows:Number(r.rows),base64:Number(r.base64)};
    }
    return {tables,rls,functions,policies,roles,encrypted};
  } finally {await client.query('ROLLBACK');}
}
export function compare(reference:Snapshot,restored:Snapshot):string[] {
  const diffs:string[]=[];
  const keys=new Set([...Object.keys(reference.tables),...Object.keys(restored.tables)]);
  for(const t of keys)if(reference.tables[t]!==restored.tables[t])diffs.push(`filas ${t}: origen ${reference.tables[t]??'-'} restaurado ${restored.tables[t]??'-'}`);
  for(const t of Object.keys(reference.rls))if(JSON.stringify(reference.rls[t])!==JSON.stringify(restored.rls[t]))diffs.push(`RLS ${t}: origen ${JSON.stringify(reference.rls[t])} restaurado ${JSON.stringify(restored.rls[t])}`);
  for(const [label,a,b] of [['función',reference.functions,restored.functions],['política',reference.policies,restored.policies]] as const) {
    for(const x of a)if(!b.includes(x))diffs.push(`${label} falta en la restauración: ${x}`);
    for(const x of b)if(!a.includes(x))diffs.push(`${label} sobra en la restauración: ${x}`);
  }
  for(const t of Object.keys(reference.encrypted))if(JSON.stringify(reference.encrypted[t])!==JSON.stringify(restored.encrypted[t]))diffs.push(`cifrado ${t}: origen ${JSON.stringify(reference.encrypted[t])} restaurado ${JSON.stringify(restored.encrypted[t])}`);
  return diffs;
}

async function freePort():Promise<number> {
  const probe=createServer();await new Promise<void>(r=>probe.listen(0,'127.0.0.1',r));
  const port=(probe.address() as {port:number}).port;await new Promise<void>(r=>probe.close(()=>r()));return port;
}
/** A throwaway local cluster; `stop()` deletes it completely. */
async function localCluster(label:string) {
  const dir=mkdtempSync(join(tmpdir(),`nexo-${label}-`)),data=join(dir,'data'),port=await freePort();
  tool('initdb',['-D',data,'-U','postgres','--auth=trust','--encoding=UTF8','--no-locale']);
  tool('pg_ctl',['-D',data,'-l',join(dir,'server.log'),'-o',`-p ${port} -h 127.0.0.1`,'-w','start']);
  const connect=async(database='postgres')=>{const c=new pg.Client({host:'127.0.0.1',port,user:'postgres',database});await c.connect();return c;};
  return {port,connect,url:(database:string)=>`postgresql://postgres@127.0.0.1:${port}/${database}`,
    stop:()=>{try {tool('pg_ctl',['-D',data,'-m','fast','-w','stop']);} finally {rmSync(dir,{recursive:true,force:true});}}};
}
/** Roles the dump refers to (grants and owners) must exist before restoring; they are created without login. */
async function createRoles(client:pg.Client,roles:string[]) {
  for(const r of roles)if(/^[a-z_][a-z0-9_]*$/.test(r)&&r!=='postgres')await client.query(`DO $$BEGIN CREATE ROLE ${r} NOLOGIN; EXCEPTION WHEN duplicate_object THEN NULL; END$$`);
}
async function restoreAndCompare(dump:string,reference:Snapshot):Promise<string[]> {
  const target=await localCluster('restore');
  try {
    const admin=await target.connect();
    await createRoles(admin,reference.roles);
    await admin.query('CREATE DATABASE nexo_restore_check');await admin.end();
    let warnings='';
    try {tool('pg_restore',['--no-comments','--exit-on-error','-d',target.url('nexo_restore_check'),dump]);}
    catch(error) {warnings=String((error as {stderr?:Buffer}).stderr??error).split('\n').filter(l=>/error/i.test(l)).slice(0,5).join('\n');}
    if(warnings)console.log(`pg_restore informó errores:\n${warnings}`);
    const db=await target.connect('nexo_restore_check');const restored=await snapshot(db);await db.end();
    const diffs=compare(reference,restored);
    console.log(`restaurado: ${Object.keys(restored.tables).length} tablas, ${Object.values(restored.tables).reduce((a,b)=>a+b,0)} filas, ${restored.functions.length} funciones, ${restored.policies.length} políticas`);
    return warnings?[...diffs,'pg_restore con errores']:diffs;
  } finally {target.stop();console.log('cluster local de restauración detenido y borrado');}
}

async function synthetic() {
  const source=await localCluster('source');
  try {
    const admin=await source.connect();
    await admin.query('CREATE ROLE nexo_migration_admin LOGIN CREATEROLE NOSUPERUSER NOBYPASSRLS');
    await admin.query('CREATE DATABASE nexo_test OWNER nexo_migration_admin');await admin.end();
    const boot=await source.connect('nexo_test');await boot.query('CREATE ROLE anon NOLOGIN;CREATE ROLE authenticated NOLOGIN');await boot.end();
    const migrator=new pg.Client({host:'127.0.0.1',port:source.port,user:'nexo_migration_admin',database:'nexo_test'});await migrator.connect();
    for(const file of readdirSync(new URL('../supabase/migrations/',import.meta.url)).filter(f=>f.endsWith('.sql')).sort()) {
      await migrator.query('BEGIN');await migrator.query(readFileSync(new URL(`../supabase/migrations/${file}`,import.meta.url),'utf8'));await migrator.query('COMMIT');
    }
    await migrator.end();
    const su=await source.connect('nexo_test');
    const owner='00000000-0000-4000-8000-000000000001';
    await su.query(`INSERT INTO nexo.users(id,display_name) VALUES('${owner}','Sintético');INSERT INTO nexo.assistant_settings(owner_id) VALUES('${owner}')`);
    await su.query(`INSERT INTO nexo.reminders(owner_id,source,title,due_at) SELECT '${owner}','manual','Recordatorio '||i,now()+i*interval '1 day' FROM generate_series(1,25) i`);
    await su.query(`INSERT INTO nexo.calendar_connections(owner_id,credentials,expires_at) VALUES('${owner}','${Buffer.from(Array.from({length:60},(_,i)=>i)).toString('base64')}',now())`);
    const reference=await snapshot(su);await su.end();
    const dir=mkdtempSync(join(tmpdir(),'nexo-dump-'));const dump=join(dir,'synthetic.dump');
    try {
      tool('pg_dump',['-Fc','-n','nexo','-f',dump,source.url('nexo_test')]);
      const diffs=await restoreAndCompare(dump,reference);
      report(diffs,reference);
    } finally {rmSync(dir,{recursive:true,force:true});}
  } finally {source.stop();console.log('cluster local de origen detenido y borrado');}
}
function report(diffs:string[],reference:Snapshot) {
  console.log(`origen: ${Object.keys(reference.tables).length} tablas, ${Object.values(reference.tables).reduce((a,b)=>a+b,0)} filas, ${reference.functions.length} funciones, ${reference.policies.length} políticas, RLS forzado en ${Object.values(reference.rls).filter(r=>r.forced).length}`);
  console.log(`cifrado en origen: ${JSON.stringify(reference.encrypted)}`);
  if(diffs.length){console.log(`FAIL ${diffs.length} diferencias:\n- ${diffs.join('\n- ')}`);process.exitCode=1;}
  else console.log('PASS restauración idéntica: filas por tabla, RLS (habilitado/forzado), funciones (SECURITY DEFINER y dueño), políticas y tokens cifrados');
}

const [cmd,...rest]=process.argv.slice(2);const arg=(n:string)=>{const i=rest.indexOf(n);return i>=0?rest[i+1]:undefined;};
if(cmd==='synthetic')await synthetic();
else if(cmd==='snapshot') {
  const url=arg('--url'),out=arg('--out');if(!url||!out)throw new Error('uso: snapshot --url <conexión> --out <archivo.json>');
  const client=new pg.Client({connectionString:url,ssl:/localhost|127\.0\.0\.1/.test(url)?undefined:{rejectUnauthorized:false}});await client.connect();
  const s=await snapshot(client);await client.end();writeFileSync(out,JSON.stringify(s,null,1));
  console.log(`referencia: ${Object.keys(s.tables).length} tablas, ${Object.values(s.tables).reduce((a,b)=>a+b,0)} filas, ${s.functions.length} funciones, ${s.policies.length} políticas → ${out}`);
}
else if(cmd==='check') {
  const dump=arg('--dump'),ref=arg('--reference');if(!dump||!ref)throw new Error('uso: check --dump <archivo> --reference <referencia.json>');
  const reference=JSON.parse(readFileSync(ref,'utf8')) as Snapshot;report(await restoreAndCompare(dump,reference),reference);
}
else if(cmd)throw new Error('uso: synthetic | snapshot --url … --out … | check --dump … --reference …');
