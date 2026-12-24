import { randomBytes,createHash } from 'node:crypto';
import { z } from 'zod';
import type { Database,Queryable } from '../providers/database.js';
const uuid=z.uuid();
const invitationInput=z.object({displayName:z.string().trim().min(1).max(120),connectionId:uuid,
  subject:z.string().trim().min(1).max(100),expiresAt:z.iso.datetime()}).strict();
export async function requireOperator(client:Queryable) {
  const result=await client.query("SELECT pg_has_role(current_user,'nexo_operator','member') AS allowed");
  if(result.rows[0]?.allowed!==true)throw new Error('operator_required');
}
async function audit(client:Queryable,action:string,user:string|null=null,invitation:string|null=null,reference:string|null=null) {
  await client.query(`INSERT INTO nexo.audit_events(actor,action,subject_user_id,invitation_id,verification_reference)
    VALUES(current_user,$1,$2,$3,$4)`,[action,user,invitation,reference]);
}
export class UserAdministration {
  constructor(private db:Database) {}
  private operator<T>(fn:(client:Queryable)=>Promise<T>) {
    return this.db.transaction(async client=>{await requireOperator(client);return fn(client);});
  }
  async invite(value:unknown) {
    const parsed=invitationInput.safeParse(value);if(!parsed.success)throw new Error('invalid_invitation');
    const v=parsed.data,expiry=Date.parse(v.expiresAt);
    if(expiry<=Date.now()||expiry>Date.now()+30*86400000)throw new Error('invalid_invitation_expiry');
    const token=randomBytes(32).toString('base64url');
    return this.operator(async client=>{
      const connection=await client.query('SELECT id,channel FROM nexo.channel_connections WHERE id=$1',[v.connectionId]);
      if(connection.rows.length!==1)throw new Error('connection_unavailable');
      if(connection.rows[0]?.channel==='whatsapp'&&!/^\d{6,20}$/.test(v.subject))throw new Error('invalid_subject');
      const result=await client.query(`INSERT INTO nexo.invitations(token_hash,display_name,connection_id,expected_subject,expires_at)
        VALUES($1,$2,$3,$4,$5) RETURNING id`,[createHash('sha256').update(token).digest('hex'),v.displayName,v.connectionId,v.subject,v.expiresAt]);
      const id=String(result.rows[0]!.id);await audit(client,'invitation_created',null,id);return {id,token};
    });
  }
  async accept(token:string,verificationReference:string) {
    if(!/^[A-Za-z0-9_-]{43}$/.test(token)||!verificationReference.trim()||verificationReference.length>120)throw new Error('invalid_invitation_proof');
    return this.operator(async client=>{
      const result=await client.query(`SELECT id,display_name,connection_id,expected_subject FROM nexo.invitations
        WHERE token_hash=$1 AND status='pending' AND expires_at>now() FOR UPDATE`,[createHash('sha256').update(token).digest('hex')]);
      const invitation=result.rows[0];if(!invitation)throw new Error('invitation_unavailable');
      const user=(await client.query('INSERT INTO nexo.users(display_name) VALUES($1) RETURNING id',[invitation.display_name])).rows[0]!;
      const owner=String(user.id);
      await client.query('INSERT INTO nexo.assistant_settings(owner_id) VALUES($1)',[owner]);
      // Administrative proof is required; no claim that a disabled channel performed verification.
      await client.query(`INSERT INTO nexo.channel_identities(owner_id,connection_id,external_subject,verified_at)
        VALUES($1,$2,$3,now())`,[owner,invitation.connection_id,invitation.expected_subject]);
      await client.query("UPDATE nexo.invitations SET status='accepted',accepted_user_id=$2,accepted_at=now() WHERE id=$1",[invitation.id,owner]);
      await audit(client,'invitation_accepted',owner,String(invitation.id),verificationReference);
      return {ownerId:owner};
    });
  }
  async revoke(id:string) {
    if(!uuid.safeParse(id).success)throw new Error('invalid_invitation');
    return this.operator(async client=>{
      const changed=await client.query("UPDATE nexo.invitations SET status='revoked' WHERE id=$1 AND status='pending' RETURNING id",[id]);
      if(changed.rows.length!==1)throw new Error('invitation_unavailable');
      await audit(client,'invitation_revoked',null,id);
    });
  }
  async deactivate(owner:string,deletionRequested=false) {
    if(!uuid.safeParse(owner).success)throw new Error('invalid_user');
    return this.operator(async client=>{
      const changed=await client.query(`UPDATE nexo.users SET status=$2,disabled_at=COALESCE(disabled_at,now()) WHERE id=$1 RETURNING id`,[owner,deletionRequested?'deletion_pending':'disabled']);
      if(changed.rows.length!==1)throw new Error('user_unavailable');
      await client.query(`UPDATE nexo.outgoing_messages SET status='unknown',error_code='user_deactivated',lease_until=NULL
        WHERE owner_id=$1 AND status='sending'`,[owner]);
      await audit(client,deletionRequested?'deletion_requested':'user_deactivated',owner);
    });
  }
  async setBudget(owner:string|null,metric:'whatsapp_cost'|'transcription_calls'|'llm_tokens',unit:string,limit:number) {
    if(owner!==null&&!uuid.safeParse(owner).success||!Number.isSafeInteger(limit)||limit<0||limit>1e12||
      !['whatsapp_cost','transcription_calls','llm_tokens'].includes(metric)||!(/^[A-Z]{3}$/.test(unit)&&metric==='whatsapp_cost'||unit==='calls'&&metric==='transcription_calls'||unit==='tokens'&&metric==='llm_tokens'))throw new Error('invalid_budget');
    return this.operator(async client=>{
      if(owner===null)await client.query(`INSERT INTO nexo.usage_budgets(owner_id,metric,unit,limit_amount) VALUES(NULL,$1,$2,$3)
        ON CONFLICT(metric,unit) WHERE owner_id IS NULL DO UPDATE SET limit_amount=excluded.limit_amount,updated_at=now()`,[metric,unit,limit]);
      else await client.query(`INSERT INTO nexo.usage_budgets(owner_id,metric,unit,limit_amount) VALUES($1,$2,$3,$4)
        ON CONFLICT(owner_id,metric,unit) WHERE owner_id IS NOT NULL DO UPDATE SET limit_amount=excluded.limit_amount,updated_at=now()`,[owner,metric,unit,limit]);
      await audit(client,`budget_changed:${metric}:${unit}`,owner);
    });
  }
  async globalUsage() {
    return this.operator(async client=>(await client.query(`SELECT metric,unit,limit_amount,allocated_amount FROM nexo.usage_budgets
      WHERE owner_id IS NULL ORDER BY metric,unit`)).rows);
  }
  async setTransportBudget(phone:string,currency:string,limit:number) {
    if(!/^\d{1,30}$/.test(phone)||! /^[A-Z]{3}$/.test(currency)||!Number.isSafeInteger(limit)||limit<0||limit>1e12)throw new Error('invalid_transport_budget');
    return this.operator(async client=>{
      await client.query(`INSERT INTO nexo.send_budgets(phone_number_id,currency,limit_micros) VALUES($1,$2,$3)
        ON CONFLICT(phone_number_id,currency) DO UPDATE SET limit_micros=excluded.limit_micros`,[phone,currency,limit]);
      await audit(client,`transport_budget_changed:${currency}`);
    });
  }
}
