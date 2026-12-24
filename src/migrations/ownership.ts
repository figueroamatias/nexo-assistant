import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { Database,Queryable } from '../providers/database.js';
const planSchema=z.object({runId:z.uuid(),ownerId:z.uuid(),identityId:z.uuid(),eventIds:z.array(z.uuid()).min(1).max(1000)}).strict();
type Plan=z.infer<typeof planSchema>;
class DryRun extends Error {}
const scopes={
  incoming_events:'t.id=ANY($1::uuid[])',
  jobs:'t.event_id=ANY($1::uuid[])',
  technical_traces:'t.job_id IN(SELECT id FROM nexo.jobs WHERE event_id=ANY($1::uuid[]))',
  outgoing_messages:'t.event_id=ANY($1::uuid[])',
  delivery_events:'t.outgoing_id IN(SELECT id FROM nexo.outgoing_messages WHERE event_id=ANY($1::uuid[]))',
  send_reservations:'t.outgoing_id IN(SELECT id FROM nexo.outgoing_messages WHERE event_id=ANY($1::uuid[]))',
} as const;
async function fingerprints(client:Queryable,eventIds:string[]) {
  const result:Record<string,{count:number;sha256:string}>={};
  for(const [table,where] of Object.entries(scopes)) {
    // Only fixed, internal SQL identifiers are interpolated. Values remain parameters.
    const rows=(await client.query(`SELECT to_jsonb(t)-'owner_id'-'identity_id'-'conversation_id' AS data FROM nexo.${table} t WHERE ${where}`,[eventIds])).rows;
    result[table]={count:rows.length,sha256:createHash('sha256').update(JSON.stringify(rows.map(r=>JSON.stringify(r.data)).sort())).digest('hex')};
  }
  return result;
}
async function prepare(client:Queryable) {
  if((await client.query("SELECT pg_has_role(current_user,'nexo_migrator','member') AS allowed")).rows[0]?.allowed!==true)throw new Error('migrator_required');
  await client.query("SET LOCAL timezone='UTC'");
  // Maintenance operation, with workers/ingress stopped. Locks prevent partial snapshots.
  await client.query('LOCK TABLE nexo.incoming_events,nexo.jobs,nexo.technical_traces,nexo.outgoing_messages,nexo.delivery_events,nexo.send_reservations,nexo.ownership_backfills IN SHARE ROW EXCLUSIVE MODE');
}
export class OwnershipMigration {
  constructor(private db:Database) {}
  private async execute<T>(commit:boolean,fn:(client:Queryable)=>Promise<T>):Promise<T> {
    let result:T|undefined;
    try {await this.db.transaction(async client=>{await prepare(client);result=await fn(client);if(!commit)throw new DryRun();});}
    catch(error) {if(!(error instanceof DryRun))throw error;}
    return result!;
  }
  apply(value:unknown,commit=false) {
    const parsed=planSchema.safeParse(value);if(!parsed.success)throw new Error('invalid_ownership_plan');
    const plan:Plan={...parsed.data,eventIds:[...parsed.data.eventIds].sort()};
    if(new Set(plan.eventIds).size!==plan.eventIds.length)throw new Error('duplicate_ownership_events');
    return this.execute(commit,async client=>{
      const previous=(await client.query('SELECT * FROM nexo.ownership_backfills WHERE id=$1 FOR UPDATE',[plan.runId])).rows[0];
      if(previous) {
        if(previous.owner_id!==plan.ownerId||previous.identity_id!==plan.identityId||JSON.stringify(previous.event_ids)!==JSON.stringify(plan.eventIds))throw new Error('ownership_run_conflict');
        if(!previous.reverted_at)return {runId:plan.runId,status:'already_applied',events:plan.eventIds.length};
      }
      const identity=(await client.query(`SELECT i.external_subject,c.external_account_id,c.external_endpoint_id FROM nexo.channel_identities i
        JOIN nexo.channel_connections c ON c.id=i.connection_id JOIN nexo.users u ON u.id=i.owner_id
        WHERE i.id=$1 AND i.owner_id=$2 AND i.status='active' AND u.status='active'`,[plan.identityId,plan.ownerId])).rows[0];
      if(!identity)throw new Error('ownership_identity_unavailable');
      const verified=await client.query(`SELECT id FROM nexo.incoming_events WHERE id=ANY($1::uuid[]) AND owner_id IS NULL
        AND account_id=$2 AND phone_number_id=$3 AND payload->>'from'=$4`,[plan.eventIds,identity.external_account_id,identity.external_endpoint_id,identity.external_subject]);
      if(verified.rows.length!==plan.eventIds.length)throw new Error('ownership_not_proven');
      const unsafeOutgoing=await client.query(`SELECT id FROM nexo.outgoing_messages WHERE event_id=ANY($1::uuid[])
        AND (account_id IS DISTINCT FROM $2 OR phone_number_id IS DISTINCT FROM $3 OR recipient IS DISTINCT FROM $4) LIMIT 1`,
      [plan.eventIds,identity.external_account_id,identity.external_endpoint_id,identity.external_subject]);
      if(unsafeOutgoing.rows.length)throw new Error('ownership_outgoing_not_proven');
      for(const [table,where] of Object.entries(scopes)) {
        if((await client.query(`SELECT 1 FROM nexo.${table} t WHERE ${where} AND owner_id IS NOT NULL LIMIT 1`,[plan.eventIds])).rows.length)throw new Error('ownership_descendant_conflict');
      }
      const before=await fingerprints(client,plan.eventIds);
      const conversation=(await client.query(`INSERT INTO nexo.conversations(owner_id,identity_id) VALUES($1,$2)
        ON CONFLICT(owner_id,identity_id) DO UPDATE SET identity_id=excluded.identity_id RETURNING id`,[plan.ownerId,plan.identityId])).rows[0]!.id;
      await client.query('UPDATE nexo.incoming_events SET owner_id=$2,identity_id=$3,conversation_id=$4 WHERE id=ANY($1::uuid[])',[plan.eventIds,plan.ownerId,plan.identityId,conversation]);
      await client.query('UPDATE nexo.jobs SET owner_id=$2 WHERE event_id=ANY($1::uuid[])',[plan.eventIds,plan.ownerId]);
      await client.query(`UPDATE nexo.technical_traces t SET owner_id=$2 WHERE ${scopes.technical_traces}`,[plan.eventIds,plan.ownerId]);
      await client.query('UPDATE nexo.outgoing_messages SET owner_id=$2,identity_id=$3,conversation_id=$4 WHERE event_id=ANY($1::uuid[])',[plan.eventIds,plan.ownerId,plan.identityId,conversation]);
      await client.query(`UPDATE nexo.delivery_events t SET owner_id=$2 WHERE ${scopes.delivery_events}`,[plan.eventIds,plan.ownerId]);
      await client.query(`UPDATE nexo.send_reservations t SET owner_id=$2 WHERE ${scopes.send_reservations}`,[plan.eventIds,plan.ownerId]);
      if(JSON.stringify(await fingerprints(client,plan.eventIds))!==JSON.stringify(before))throw new Error('historical_data_changed');
      await client.query(`INSERT INTO nexo.ownership_backfills(id,owner_id,identity_id,event_ids,fingerprints) VALUES($1,$2,$3,$4,$5::jsonb)
        ON CONFLICT(id) DO UPDATE SET reverted_at=NULL`,[plan.runId,plan.ownerId,plan.identityId,plan.eventIds,JSON.stringify(before)]);
      return {runId:plan.runId,status:commit?'applied':'dry_run',events:plan.eventIds.length};
    });
  }
  revert(runId:string,commit=false) {
    if(!z.uuid().safeParse(runId).success)throw new Error('invalid_ownership_run');
    return this.execute(commit,async client=>{
      const manifest=(await client.query('SELECT * FROM nexo.ownership_backfills WHERE id=$1 FOR UPDATE',[runId])).rows[0];
      if(!manifest)throw new Error('ownership_run_unavailable');
      if(manifest.reverted_at)return {runId,status:'already_reverted'};
      const ids=manifest.event_ids as string[];
      const expected=manifest.fingerprints;
      // Compare parsed objects canonically; JSONB key ordering is not JS insertion order.
      const actual=await fingerprints(client,ids);
      for(const [table,value] of Object.entries(actual)) {
        const recorded=(expected as Record<string,{count:number;sha256:string}>)[table];
        if(!recorded||recorded.count!==value.count||recorded.sha256!==value.sha256)throw new Error('rollback_unsafe_data_changed');
      }
      for(const [table,where] of Object.entries(scopes)) {
        if((await client.query(`SELECT 1 FROM nexo.${table} t WHERE ${where} AND owner_id IS DISTINCT FROM $2::uuid LIMIT 1`,[ids,manifest.owner_id])).rows.length)throw new Error('rollback_unsafe_owner_changed');
      }
      await client.query(`UPDATE nexo.delivery_events t SET owner_id=NULL WHERE ${scopes.delivery_events}`,[ids]);
      await client.query(`UPDATE nexo.send_reservations t SET owner_id=NULL WHERE ${scopes.send_reservations}`,[ids]);
      await client.query(`UPDATE nexo.technical_traces t SET owner_id=NULL WHERE ${scopes.technical_traces}`,[ids]);
      await client.query('UPDATE nexo.outgoing_messages SET owner_id=NULL,identity_id=NULL,conversation_id=NULL WHERE event_id=ANY($1::uuid[])',[ids]);
      await client.query('UPDATE nexo.jobs SET owner_id=NULL WHERE event_id=ANY($1::uuid[])',[ids]);
      await client.query('UPDATE nexo.incoming_events SET owner_id=NULL,identity_id=NULL,conversation_id=NULL WHERE id=ANY($1::uuid[])',[ids]);
      await client.query('UPDATE nexo.ownership_backfills SET reverted_at=now() WHERE id=$1',[runId]);
      return {runId,status:commit?'reverted':'dry_run'};
    });
  }
}
