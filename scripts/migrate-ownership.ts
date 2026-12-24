import { readFileSync } from 'node:fs';
import { readConfig } from '../src/config.js';
import { connectDatabase,transactional } from '../src/providers/database.js';
import { OwnershipMigration } from '../src/migrations/ownership.js';
async function main() {
  const file=process.argv[2];if(!file)throw new Error('ownership_plan_required');
  const url=process.env.NEXO_MIGRATION_DATABASE_URL;
  if(!url||!['localhost','127.0.0.1','[::1]'].includes(new URL(url).hostname))throw new Error('explicit_local_migration_database_required');
  const input=JSON.parse(readFileSync(file,'utf8')) as unknown;
  const pool=connectDatabase(readConfig({DATABASE_URL:url}));
  try {
    const migration=new OwnershipMigration(transactional(pool));
    const commit=process.argv.includes('--apply');
    const result=process.argv.includes('--revert')
      ?await migration.revert(String((input as {runId?:string}).runId??''),commit):await migration.apply(input,commit);
    console.log(JSON.stringify(result));
  } finally {await pool.end();}
}
main().catch(()=>{console.error('Ownership migration rejected; verify the reviewed local plan, role and unchanged snapshot.');process.exitCode=1;});
