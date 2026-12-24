// Read-only operational report. A local in-memory demo is explicit; remote access requires an explicit CLI flag.
import { readFileSync,readdirSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { stage9Diagnostics } from '../src/observability.js';
import { connectDatabase,transactional,type Database,type Queryable } from '../src/providers/database.js';
import { readConfig } from '../src/config.js';

async function demo() {
  const pg=new PGlite();
  const wrap=(client:{query:PGlite['query']}):Queryable=>({query:async(sql,values)=>({rows:(await client.query<Record<string,unknown>>(sql,values)).rows})});
  const db:Database={...wrap(pg),transaction:fn=>pg.transaction(tx=>fn(wrap(tx)))};
  try {
    const migrations=new URL('../supabase/migrations/',import.meta.url);
    for(const file of readdirSync(migrations).filter(f=>f.endsWith('.sql')).sort())await pg.exec(readFileSync(new URL(file,migrations),'utf8'));
    await pg.exec(`INSERT INTO nexo.users(id,display_name) VALUES('00000000-0000-4000-8000-000000000001','Synthetic');
      INSERT INTO nexo.automation_runs(owner_id,task,last_status,last_success_at) VALUES('00000000-0000-4000-8000-000000000001','calendar','ok',now());
      INSERT INTO nexo.meta_periods(phone_number_id,period,free_used) SELECT '200',nexo.meta_period(billing_timezone),12 FROM nexo.meta_budget_policy;
      INSERT INTO nexo.usage_reservations(owner_id,operation_key,attempt,metric,unit,quantity,outcome)
       VALUES('00000000-0000-4000-8000-000000000001','synthetic-demo',1,'llm_tokens','tokens',9000,'confirmed')`);
    return await stage9Diagnostics(db);
  } finally {await pg.close();}
}
async function main() {
  const args=process.argv.slice(2);
  if(args.some(a=>!['--local-demo','--remote-read-approved'].includes(a)))throw new Error('invalid_arguments');
  if(args.includes('--local-demo')) {console.log(JSON.stringify(await demo(),null,2));return;}
  // Do not autoload .env: selecting a production database must be deliberate.
  const url=new URL(process.env.DATABASE_URL??'');
  const local=['localhost','127.0.0.1','[::1]'].includes(url.hostname);
  if(!local&&!args.includes('--remote-read-approved'))throw new Error('remote_read_requires_approval');
  const pool=connectDatabase(readConfig({DATABASE_URL:url.toString(),DATABASE_CA_FILE:process.env.DATABASE_CA_FILE}));
  try {console.log(JSON.stringify(await stage9Diagnostics(transactional(pool)),null,2));} finally {await pool.end();}
}
main().catch(()=>{console.error('Diagnostic failed. Check the selected database, read permissions and stage 9 migrations. No provider details are printed.');process.exitCode=1;});
