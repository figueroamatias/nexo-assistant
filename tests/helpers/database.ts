import { PGlite } from '@electric-sql/pglite';
import { readFileSync, readdirSync } from 'node:fs';
import type { Database,Queryable } from '../../src/providers/database.js';
export const ownerA='00000000-0000-4000-8000-000000000001';
export const ownerB='00000000-0000-4000-8000-000000000002';
export const connection='00000000-0000-4000-8000-000000000100';
export function adapter(db:PGlite):Database {
  const wrap=(client:{query: PGlite['query']}):Queryable=>({query:async(sql,values)=>({rows:(await client.query<Record<string,unknown>>(sql,values)).rows})});
  return {...wrap(db),transaction:fn=>db.transaction(tx=>fn(wrap(tx)))};
}
export function migrationFiles() {
  return readdirSync(new URL('../../supabase/migrations/',import.meta.url)).filter(f=>f.endsWith('.sql')).sort();
}
export async function migrate(db:PGlite, files=migrationFiles()) {
  for(const file of files)await db.exec(readFileSync(new URL(`../../supabase/migrations/${file}`,import.meta.url),'utf8'));
}
export async function seed(db:PGlite) {
  await db.query("INSERT INTO nexo.send_budgets(phone_number_id,currency,limit_micros) VALUES('200','USD',100)");
  await db.query(`INSERT INTO nexo.users(id,display_name) VALUES($1,'A'),($2,'B')`,[ownerA,ownerB]);
  await db.query(`INSERT INTO nexo.assistant_settings(owner_id,transcription_enabled) VALUES($1,true),($2,true)`,[ownerA,ownerB]);
  await db.query(`INSERT INTO nexo.usage_budgets(owner_id,metric,unit,limit_amount)
    SELECT owner_id,metric,unit,1000 FROM (VALUES(NULL::uuid),($1::uuid),($2::uuid)) AS owners(owner_id)
    CROSS JOIN (VALUES('whatsapp_cost','USD'),('transcription_calls','calls')) AS metrics(metric,unit)`,[ownerA,ownerB]);
  await db.query(`INSERT INTO nexo.channel_connections(id,channel,external_account_id,external_endpoint_id,status)
    VALUES($1,'whatsapp','100','200','active')`,[connection]);
  await db.query(`INSERT INTO nexo.channel_identities(owner_id,connection_id,external_subject,verified_at)
    VALUES($1,$3,'123456789',now()),($2,$3,'987654321',now())`,[ownerA,ownerB,connection]);
}
