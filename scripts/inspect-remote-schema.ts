// Read-only inspection of the remote schema before applying stage 6 migrations.
// Usage: tsx scripts/inspect-remote-schema.ts <path-to-.env>. Never prints the connection string.
import { readFileSync } from 'node:fs';
import { dirname,resolve } from 'node:path';
import { parse } from 'dotenv';
import pg from 'pg';

const envPath=resolve(process.argv[2]??'.env');
const env=parse(readFileSync(envPath));
if(!env.DATABASE_URL)throw new Error('DATABASE_URL missing');
const url=new URL(env.DATABASE_URL);
for(const key of ['sslmode','sslcert','sslkey','sslrootcert'])url.searchParams.delete(key);
const client=new pg.Client({connectionString:url.toString(),statement_timeout:10000,
  ssl:{rejectUnauthorized:true,...(env.DATABASE_CA_FILE?{ca:readFileSync(resolve(dirname(envPath),env.DATABASE_CA_FILE),'utf8')}:{})}});
const rows=async(sql:string)=>(await client.query(sql)).rows;
await client.connect();
try {
  await client.query('BEGIN TRANSACTION READ ONLY');
  console.log('who:',await rows(`SELECT current_user AS "user", session_user, (SELECT rolsuper FROM pg_roles WHERE rolname=current_user) AS superuser,
    has_schema_privilege(current_user,'nexo','CREATE') AS can_create_in_nexo, pg_has_role(current_user,'nexo_router','MEMBER') AS member_router`));
  console.log('roles:',(await rows(`SELECT rolname FROM pg_roles WHERE rolname LIKE 'nexo%' ORDER BY 1`)).map(r=>r.rolname).join(', '));
  console.log('schema owner:',await rows(`SELECT nspowner::regrole::text AS owner FROM pg_namespace WHERE nspname='nexo'`));
  const tables=(await rows(`SELECT table_name FROM information_schema.tables WHERE table_schema='nexo' ORDER BY 1`)).map(r=>String(r.table_name));
  console.log('nexo tables:',tables.join(', '));
  for(const [stage,prefix] of [['3','assistant_'],['4','memory'],['5','calendar_'],['6','gmail_']] as const)
    console.log(`stage ${stage} (${prefix}*):`,tables.filter(t=>t.startsWith(prefix)).length);
  console.log('table owners:',await rows(`SELECT tableowner, count(*)::int AS n FROM pg_tables WHERE schemaname='nexo' GROUP BY 1`));
  const tracking=await rows(`SELECT table_schema, table_name FROM information_schema.tables WHERE table_name ILIKE '%migration%'`);
  console.log('migration tracking tables:',tracking);
  for(const t of tracking)console.log(`${t.table_schema}.${t.table_name}:`,
    (await rows(`SELECT * FROM "${t.table_schema}"."${t.table_name}" ORDER BY 1 DESC LIMIT 15`)).map(r=>[r.version??Object.values(r)[0],r.name??""].join(" ")));
} finally {
  await client.query('ROLLBACK').catch(()=>{});
  await client.end();
}
