import { asUser, type Database, type Queryable } from '../providers/database.js';
import type { Config } from '../config.js';
import type { DeliveryStatus } from '../providers/meta.js';
import { reserveUsage,UsageDenied } from '../services/usage.js';
import { enqueueMetaWarnings,exhaustMeta,reserveMeta } from '../services/meta-budget.js';
/** Meta's monthly limit refused this send; the claim transaction rolls back like UsageDenied. */
export class MetaDenied extends Error {constructor(readonly outgoingId:unknown,readonly code:'meta_budget_exhausted'|'meta_budget_unconfigured') {super(code);}}
type Ingress={id:string;payload:unknown;accountId?:string;phoneId?:string};
export type IngressOutcome={index:number;outcome:'persisted'|'duplicate'|'identity_unavailable'|'authorization_or_conflict';jobId?:string};
export class EventRepository {
  constructor(public db:Database,readonly ownerId?:string) {}
  forUser(ownerId:string) {return new EventRepository(this.db,ownerId);}
  private scoped<T>(fn:(client:Queryable,owner:string)=>Promise<T>) {
    if(!this.ownerId)throw new Error('user_context_required');
    const owner=this.ownerId;return asUser(this.db,owner,client=>fn(client,owner));
  }
  private query(sql:string,values:unknown[]=[]) {
    return this.scoped((client,owner)=>client.query(sql,[owner,...values]));
  }
  async ready() {await this.db.query('SELECT j.owner_id,o.owner_id FROM nexo.jobs j CROSS JOIN nexo.outgoing_messages o LIMIT 0');}
  async pendingOwners() {
    const result=await this.db.query('SELECT owner_id FROM nexo.pending_owners()');
    return result.rows.map(r=>String(r.owner_id)).filter(id=>!this.ownerId||id===this.ownerId);
  }
  async resolve(account:string,phone:string,subject:string) {
    const result=await this.db.query('SELECT * FROM nexo.resolve_identity($1,$2,$3)',[account,phone,subject]);
    return result.rows.length===1?result.rows[0]:undefined;
  }
  // Only trusted ingress calls this after validating provider signature/account/endpoint.
  async accept(events:Ingress[]) {
    const resolved:(Ingress & {index:number;owner_id:string;identity_id:string})[]=[];
    const outcomes:IngressOutcome[]=[];
    for(const [index,event] of events.entries()) {
      const from=typeof event.payload==='object'&&event.payload!==null&&'from' in event.payload?String(event.payload.from):'';
      const identity=await this.resolve(event.accountId??'',event.phoneId??'',from);
      if(identity && (!this.ownerId||this.ownerId===identity.owner_id))resolved.push({...event,index,owner_id:String(identity.owner_id),identity_id:String(identity.identity_id)});
      else outcomes.push({index,outcome:'identity_unavailable'});
    }
    await this.db.transaction(async client=>{
      for(const event of resolved) {
        await client.query("SELECT set_config('nexo.owner_id',$1,true)",[event.owner_id]);
        const persisted=await client.query(`WITH authorized AS (
          SELECT i.id,i.owner_id FROM nexo.channel_identities i JOIN nexo.users u ON u.id=i.owner_id
          JOIN nexo.channel_connections c ON c.id=i.connection_id
          WHERE i.id=$1 AND i.owner_id=$2 AND i.status='active' AND u.status='active' AND c.status='active'
        ), conversation AS (
          INSERT INTO nexo.conversations(owner_id,identity_id) SELECT owner_id,id FROM authorized
          ON CONFLICT(owner_id,identity_id) DO UPDATE SET identity_id=excluded.identity_id RETURNING id,owner_id,identity_id
        ), incoming AS (
          INSERT INTO nexo.incoming_events(provider_id,payload,account_id,phone_number_id,owner_id,identity_id,conversation_id)
          SELECT $3,$4::jsonb,$5,$6,owner_id,identity_id,id FROM conversation
          ON CONFLICT(provider_id) DO NOTHING RETURNING id,owner_id
        ), queued AS (
          INSERT INTO nexo.jobs(event_id,owner_id) SELECT id,owner_id FROM incoming RETURNING id,owner_id
        ) INSERT INTO nexo.technical_traces(job_id,owner_id,code) SELECT id,owner_id,'received' FROM queued RETURNING job_id`,
        [event.identity_id,event.owner_id,event.id,JSON.stringify(event.payload),event.accountId,event.phoneId]);
        if(persisted.rows[0])outcomes.push({index:event.index,outcome:'persisted',jobId:String(persisted.rows[0].job_id)});
        else {
          const existing=await client.query('SELECT j.id FROM nexo.incoming_events e JOIN nexo.jobs j ON j.event_id=e.id AND j.owner_id=e.owner_id WHERE e.owner_id=$1 AND e.provider_id=$2',[event.owner_id,event.id]);
          outcomes.push(existing.rows[0]?{index:event.index,outcome:'duplicate',jobId:String(existing.rows[0].id)}:
            {index:event.index,outcome:'authorization_or_conflict'});
        }
      }
    });
    return outcomes.sort((a,b)=>a.index-b.index);
  }
  async claim() {
    const result=await this.query(`WITH candidate AS (
      SELECT j.id FROM nexo.jobs j JOIN nexo.incoming_events e ON e.id=j.event_id AND e.owner_id=j.owner_id
      JOIN nexo.channel_identities i ON i.id=e.identity_id AND i.owner_id=e.owner_id AND i.status='active'
      JOIN nexo.channel_connections c ON c.id=i.connection_id AND c.status='active'
      WHERE j.owner_id=$1 AND j.attempts<5 AND ((j.status='pending' AND j.available_at<=now()) OR (j.status='running' AND j.lease_until<now()))
      ORDER BY j.available_at,j.id FOR UPDATE OF j SKIP LOCKED LIMIT 1
    ), claimed AS (
      UPDATE nexo.jobs j SET status='running',attempts=attempts+1,lease_until=now()+interval '30 seconds',lease_token=gen_random_uuid()
      FROM candidate c WHERE j.id=c.id AND j.owner_id=$1 RETURNING j.*
    ) SELECT c.*,e.payload,e.account_id,e.phone_number_id,e.identity_id,e.conversation_id
      FROM claimed c JOIN nexo.incoming_events e ON e.id=c.event_id AND e.owner_id=c.owner_id`);
    return result.rows[0];
  }
  async complete(id:unknown,token:unknown) {
    await this.query(`WITH finished AS (UPDATE nexo.jobs SET status='done',lease_until=NULL
      WHERE owner_id=$1 AND id=$2 AND lease_token=$3 AND status='running' AND lease_until>now() RETURNING id,owner_id)
      INSERT INTO nexo.technical_traces(job_id,owner_id,code) SELECT id,owner_id,'stage1_received' FROM finished`,[id,token]);
  }
  async fail(id:unknown,token:unknown,errorCode?:string,retryAfter=0) {
    await this.query(`UPDATE nexo.jobs SET status=CASE WHEN attempts>=5 THEN 'failed' ELSE 'pending' END,
      available_at=now()+make_interval(secs=>GREATEST($5::double precision,LEAST(300,power(2,attempts)::integer))),lease_until=NULL,
      error_code=COALESCE($4,error_code)
      WHERE owner_id=$1 AND id=$2 AND lease_token=$3 AND status='running' AND lease_until>now()`,[id,token,errorCode??null,Math.min(86400,Math.max(0,retryAfter))]);
  }
  async reap() {
    await this.query(`UPDATE nexo.jobs SET status='failed',lease_until=NULL WHERE owner_id=$1 AND status='running' AND attempts>=5 AND lease_until<now()`);
    await this.query(`UPDATE nexo.outgoing_messages SET status='unknown',error_code='send_interrupted',lease_until=NULL
      WHERE owner_id=$1 AND status='sending' AND lease_until<now()`);
  }
  async renew(id:unknown,token:unknown) {
    return (await this.query(`UPDATE nexo.jobs SET lease_until=now()+interval '30 seconds'
      WHERE owner_id=$1 AND id=$2 AND lease_token=$3 AND status='running' AND lease_until>now() RETURNING id`,[id,token])).rows.length===1;
  }
  async jobAllowed(id:unknown,token:unknown) {
    return (await this.query(`SELECT j.id FROM nexo.jobs j JOIN nexo.incoming_events e ON e.id=j.event_id AND e.owner_id=j.owner_id
      JOIN nexo.channel_identities i ON i.id=e.identity_id AND i.owner_id=e.owner_id AND i.status='active'
      JOIN nexo.channel_connections c ON c.id=i.connection_id AND c.status='active'
      WHERE j.owner_id=$1 AND j.id=$2 AND j.lease_token=$3 AND j.status='running' AND j.lease_until>now()`,[id,token])).rows.length===1;
  }
  /**
   * `before` is an optional separate message that must reach the user ahead of the reply (the daily summary when
   * summary and reply do not fit in one WhatsApp message). The outbox sends by created_at, so it is dated 1 ms earlier.
   */
  async processed(id:unknown,token:unknown,text:string|null,reply:string,errorCode?:string,before?:string) {
    await this.query(`WITH finished AS (
      UPDATE nexo.jobs SET status='done',lease_until=NULL,error_code=COALESCE($6,error_code) WHERE owner_id=$1 AND id=$2 AND lease_token=$3
      AND status='running' AND lease_until>now() RETURNING id,event_id,owner_id
    ), saved AS (
      UPDATE nexo.incoming_events e SET processed_text=$4,processed_at=now() FROM finished f
      WHERE e.id=f.event_id AND e.owner_id=f.owner_id RETURNING e.*
    ), target AS (
      SELECT e.id,e.owner_id,e.identity_id,e.conversation_id,e.account_id,e.phone_number_id,i.external_subject
      FROM saved e JOIN nexo.channel_identities i ON i.owner_id=e.owner_id AND i.id=e.identity_id AND i.status='active'
      JOIN nexo.channel_connections c ON c.id=i.connection_id AND c.status='active'
    ), outgoing AS (
      INSERT INTO nexo.outgoing_messages(event_id,owner_id,identity_id,conversation_id,account_id,phone_number_id,recipient,body)
      SELECT id,owner_id,identity_id,conversation_id,account_id,phone_number_id,external_subject,$5 FROM target
      ON CONFLICT(event_id) DO NOTHING
    ), ahead AS (
      INSERT INTO nexo.outgoing_messages(owner_id,identity_id,conversation_id,account_id,phone_number_id,recipient,body,origin,notification_key,expires_at,created_at)
      SELECT owner_id,identity_id,conversation_id,account_id,phone_number_id,external_subject,left($7::text,4096),'notification',
        'summary:first:'||id::text,now()+interval '24 hours',now()-interval '1 millisecond'
      FROM target WHERE length($7::text)>0
      ON CONFLICT(owner_id,notification_key) WHERE notification_key IS NOT NULL DO NOTHING
    ) INSERT INTO nexo.technical_traces(job_id,owner_id,code) SELECT id,owner_id,'processed' FROM finished`,[id,token,text,reply,errorCode??null,before??null]);
  }
  /** Closes a job without generating a reply (while Meta's monthly limit suspends the service). */
  async processedWithoutReply(id:unknown,token:unknown,errorCode:string) {
    await this.query(`WITH finished AS (
      UPDATE nexo.jobs SET status='done',lease_until=NULL,error_code=$4 WHERE owner_id=$1 AND id=$2 AND lease_token=$3
      AND status='running' AND lease_until>now() RETURNING id,event_id,owner_id
    ), saved AS (UPDATE nexo.incoming_events e SET processed_at=now() FROM finished f WHERE e.id=f.event_id AND e.owner_id=f.owner_id)
    INSERT INTO nexo.technical_traces(job_id,owner_id,code) SELECT id,owner_id,'processed' FROM finished`,[id,token,errorCode]);
  }
  async permanentFailure(id:unknown,token:unknown,code:string) {
    await this.query(`UPDATE nexo.jobs SET status='failed',lease_until=NULL,error_code=$4
      WHERE owner_id=$1 AND id=$2 AND lease_token=$3 AND status='running' AND lease_until>now()`,[id,token,code]);
  }
  async recordStatuses(statuses:DeliveryStatus[],config:Config) {
    for(const status of statuses) {
      const identity=await this.resolve(config.META_WABA_ID??'',config.META_PHONE_NUMBER_ID??'',status.recipient_id);
      if(!identity||this.ownerId&&identity.owner_id!==this.ownerId)continue;
      await this.forUser(String(identity.owner_id)).query(`WITH matched AS (
        SELECT id FROM nexo.outgoing_messages WHERE owner_id=$1 AND account_id=$2 AND phone_number_id=$3 AND recipient=$4 AND identity_id=$11
        AND (provider_id=$5 OR (id=$6::uuid AND (provider_id IS NULL OR provider_id=$5)))
      ), saved AS (
        INSERT INTO nexo.delivery_events(owner_id,provider_id,status,provider_timestamp,outgoing_id,pricing,error_codes)
        SELECT $1,$5,$7,to_timestamp($8::double precision),id,$9::jsonb,$10::jsonb FROM matched ON CONFLICT DO NOTHING
      ), updated AS (UPDATE nexo.outgoing_messages o SET provider_id=COALESCE(o.provider_id,$5),status='accepted',
        accepted_at=COALESCE(o.accepted_at,now()),lease_until=NULL,error_code=NULL FROM matched m WHERE o.id=m.id AND o.owner_id=$1 RETURNING o.id)
      -- Meta's pricing object reconciles the monthly counters; a late webhook goes to the charge's own period.
      SELECT nexo.reconcile_meta_charge($1,id,$12::boolean,$13::boolean) FROM updated`,
      [config.META_WABA_ID,config.META_PHONE_NUMBER_ID,status.recipient_id,status.id,status.biz_opaque_callback_data??null,
        status.status,Number(status.timestamp),JSON.stringify(status.pricing??null),JSON.stringify(status.errors?.map(e=>e.code)??[]),identity.identity_id,
        status.pricing?.billable??null,status.status==='failed']);
    }
  }
  async claimOutgoing(config:Config) {
    try {return await this.scoped(async(client,owner)=>{
      const enabled=config.CHANNEL_MODE!=='disabled'&&config.WHATSAPP_SEND_ENABLED&&!!config.META_ACCESS_TOKEN&&!!config.META_GRAPH_VERSION;
      const pricing=!!config.WHATSAPP_PRICING_SOURCE&&!!config.WHATSAPP_PRICING_VALID_UNTIL&&Date.parse(config.WHATSAPP_PRICING_VALID_UNTIL)>Date.now();
      const currency=config.WHATSAPP_BUDGET_CURRENCY??'UNSET',cost=config.WHATSAPP_SERVICE_MAX_COST_MICROS??0;
      const result=await client.query(`WITH candidate AS MATERIALIZED (
        SELECT o.*,CASE WHEN o.expires_at IS NOT NULL AND o.expires_at<=now() THEN 'notification_expired'
          WHEN o.kind<>'service' THEN 'template_disabled'
          WHEN cardinality($2::text[])>0 AND NOT(o.recipient=ANY($2::text[])) THEN 'recipient_denied'
          WHEN NOT $5::boolean THEN 'sending_disabled'
          WHEN NOT EXISTS(SELECT 1 FROM nexo.incoming_events e WHERE e.owner_id=o.owner_id AND e.identity_id=o.identity_id
            AND e.account_id=o.account_id AND e.phone_number_id=o.phone_number_id AND e.payload->>'from'=o.recipient
            AND (e.payload->>'timestamp')~'^[0-9]{1,12}$' AND to_timestamp((e.payload->>'timestamp')::double precision)>now()-interval '24 hours'
            AND to_timestamp((e.payload->>'timestamp')::double precision)<=now()) THEN 'window_closed'
          WHEN NOT $6::boolean OR $7::bigint<=0 OR $8='UNSET' THEN 'pricing_unverified' ELSE NULL END AS reason
        FROM nexo.outgoing_messages o
        JOIN nexo.channel_identities i ON i.id=o.identity_id AND i.owner_id=o.owner_id AND i.external_subject=o.recipient AND i.status='active'
        JOIN nexo.channel_connections c ON c.id=i.connection_id AND c.status='active'
        WHERE o.owner_id=$1 AND o.account_id=$3 AND o.phone_number_id=$4 AND o.status IN ('pending','blocked') AND o.attempts<5 AND o.available_at<=now()
        -- Replies first (with the day's summary split from its reply, dated 1 ms earlier so it goes ahead of it);
        -- then cost warnings and the final notice, so they arrive before the limit they announce; then other notices.
        ORDER BY CASE WHEN o.notification_key IS NULL OR o.notification_key LIKE 'summary:first:%' THEN 0
          WHEN o.notification_key LIKE 'meta:%' THEN 1 ELSE 2 END,o.created_at,o.id FOR UPDATE OF o SKIP LOCKED LIMIT 1
      ), reserved AS (
        SELECT c.id FROM candidate c WHERE c.reason IS NULL AND nexo.reserve_transport_budget(
          $1,c.id,c.attempts+1,c.phone_number_id,$8,$7,$11,$10)
      ), changed AS (
        UPDATE nexo.outgoing_messages o SET status=CASE WHEN EXISTS(SELECT 1 FROM reserved) THEN 'sending' WHEN c.reason='notification_expired' THEN 'failed' ELSE 'blocked' END,
          -- A reminder notice sent more than 15 minutes after its time says so (key: reminder:<id>:<minutes>:<epoch>).
          body=CASE WHEN EXISTS(SELECT 1 FROM reserved) AND o.notification_key ~ '^reminder:[0-9a-f-]{36}:[0-9]{1,5}:[0-9]{1,12}$'
            AND now()>to_timestamp(split_part(o.notification_key,':',4)::double precision)+interval '15 minutes' AND o.body NOT LIKE '%(aviso atrasado)'
            THEN left(o.body,4070)||' (aviso atrasado)' ELSE o.body END,
          error_code=CASE WHEN EXISTS(SELECT 1 FROM reserved) THEN NULL ELSE COALESCE(c.reason,'budget_exhausted') END,
          attempts=o.attempts+CASE WHEN EXISTS(SELECT 1 FROM reserved) THEN 1 ELSE 0 END,
          available_at=now()+interval '30 seconds',send_token=gen_random_uuid(),
          lease_until=CASE WHEN EXISTS(SELECT 1 FROM reserved) THEN now()+make_interval(secs=>$9::double precision) ELSE NULL END
        FROM candidate c WHERE o.id=c.id AND o.owner_id=$1 RETURNING o.*
      ) SELECT * FROM changed WHERE status='sending'`,[owner,(config.WHATSAPP_ALLOWED_USERS??config.WHATSAPP_ALLOWED_USER??'').split(',').filter(Boolean),
        config.META_WABA_ID??'',config.META_PHONE_NUMBER_ID??'',enabled,pricing,cost,currency,Math.ceil(config.PROVIDER_TIMEOUT_MS/1000)+30,config.WHATSAPP_PRICING_SOURCE??'',config.WHATSAPP_BUDGET_MICROS]);
      const outgoing=result.rows[0];
      if(outgoing&&!await reserveUsage(client,owner,String(outgoing.id),Number(outgoing.attempts),'whatsapp_cost',currency,cost))throw new UsageDenied(outgoing.id);
      if(outgoing) {
        // Monthly Meta limit (free service tier + USD budget), reserved in the same transaction as the send.
        const meta=await reserveMeta(client,owner,outgoing.id,Number(outgoing.attempts),outgoing.phone_number_id);
        if(meta.decision==='exhausted'||meta.decision==='unconfigured')throw new MetaDenied(outgoing.id,meta.decision==='exhausted'?'meta_budget_exhausted':'meta_budget_unconfigured');
        await enqueueMetaWarnings(client,owner,meta);
      }
      return outgoing;
    });}catch(error) {
      if(error instanceof MetaDenied) {
        // Nothing is sent or deleted: the message stays blocked until the next period (or a confirmed higher limit).
        // Same lock order as a claim (message row first, then the monthly period), so two workers cannot deadlock.
        await this.scoped(async(client,owner)=>{
          await client.query(`UPDATE nexo.outgoing_messages SET status='blocked',error_code=$3,available_at=now()+interval '5 minutes'
            WHERE owner_id=$1 AND id=$2 AND status IN ('pending','blocked')`,[owner,error.outgoingId,error.code]);
          if(error.code==='meta_budget_exhausted')await exhaustMeta(client,owner);
        });
        return undefined;
      }
      if(!(error instanceof UsageDenied))throw error;
      // The transaction rolled back outbox/transport/all usage reservations together.
      await this.query(`UPDATE nexo.outgoing_messages SET status='blocked',error_code='usage_limit_exhausted',available_at=now()+interval '30 seconds'
        WHERE owner_id=$1 AND id=$2 AND status IN ('pending','blocked')`,[error.outgoingId]);
      return undefined;
    }
  }
  async outgoingAccepted(id:unknown,providerId:string,token:unknown) {
    await this.query(`WITH sent AS (
      UPDATE nexo.outgoing_messages SET status='accepted',provider_id=$3,accepted_at=COALESCE(accepted_at,now()),lease_until=NULL,error_code=NULL
      WHERE owner_id=$1 AND id=$2 AND send_token=$4 AND status IN ('sending','unknown','accepted') AND (provider_id IS NULL OR provider_id=$3) RETURNING event_id,owner_id
    ) INSERT INTO nexo.technical_traces(job_id,owner_id,code) SELECT j.id,j.owner_id,'send_accepted'
      FROM nexo.jobs j JOIN sent s ON s.event_id=j.event_id AND s.owner_id=j.owner_id`,[id,providerId,token]);
  }
  async outgoingStillAllowed(id:unknown,token:unknown) {
    return (await this.query(`SELECT o.id FROM nexo.outgoing_messages o
      JOIN nexo.channel_identities i ON i.id=o.identity_id AND i.owner_id=o.owner_id AND i.external_subject=o.recipient AND i.status='active'
      JOIN nexo.channel_connections c ON c.id=i.connection_id AND c.status='active'
      WHERE o.owner_id=$1 AND o.id=$2 AND o.send_token=$3 AND o.status='sending' AND o.lease_until>now() AND o.kind='service'
      AND EXISTS(SELECT 1 FROM nexo.incoming_events e WHERE e.owner_id=o.owner_id AND e.identity_id=o.identity_id
        AND e.account_id=o.account_id AND e.phone_number_id=o.phone_number_id AND e.payload->>'from'=o.recipient
        AND (e.payload->>'timestamp')~'^[0-9]{1,12}$' AND to_timestamp((e.payload->>'timestamp')::double precision)>now()-interval '24 hours'
        AND to_timestamp((e.payload->>'timestamp')::double precision)<=now())`,[id,token])).rows.length===1;
  }
  async outgoingFailed(id:unknown,code:string,ambiguous:boolean,retry:boolean,retryAfter=0,token:unknown=null) {
    await this.query(`UPDATE nexo.outgoing_messages SET status=CASE WHEN $4::boolean THEN 'unknown' WHEN $5::boolean AND attempts<5 THEN 'pending' ELSE 'failed' END,
      error_code=$3,lease_until=NULL,available_at=now()+make_interval(secs=>GREATEST($6::double precision,LEAST(300,power(2,attempts)))+random())
      WHERE owner_id=$1 AND id=$2 AND send_token=$7 AND status='sending'`,[id,code,ambiguous,retry,retryAfter,token]);
  }
  async conversations() {return (await this.query('SELECT id,created_at FROM nexo.conversations WHERE owner_id=$1 ORDER BY created_at,id LIMIT 100')).rows;}
  async messages(conversationId:string) {
    return (await this.query(`SELECT id,payload,processed_text,received_at FROM nexo.incoming_events
      WHERE owner_id=$1 AND conversation_id=$2 ORDER BY received_at,id LIMIT 100`,[conversationId])).rows;
  }
}
