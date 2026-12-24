import { asUser,type Database,type Queryable } from '../providers/database.js';
import type { CalendarService } from '../calendar/service.js';
import type { GmailService } from '../gmail/service.js';
import type { NotesService } from '../notes/service.js';
import type { RemindersService } from '../reminders/service.js';
import { metaStatus,metaSuspended } from '../services/meta-budget.js';
import { safeErrorCode,safeLogRecord } from '../logging.js';
import type { DailySummary } from './summary.js';
import { localDay,nextDay,nextMorning,safeZone,zonedInstant } from './time.js';
import { whatsappWindow } from './window.js';

export type AutomationTask='gmail.personal'|'gmail.university'|'calendar'|'notes'|'summary.morning';
export interface AutomationDeps {gmail?:GmailService;calendar?:CalendarService;notes?:NotesService;reminders?:RemindersService;summary?:DailySummary}
/** Important-mail alert: only that it arrived, sender and subject (plan, stage 6/8). No body, no summary. */
export function gmailAlertText(account:'personal'|'university',sender:string,subject:string):string {
  const clean=(v:string)=>v.replace(/[\r\n\p{Cc}]/gu,' ').trim().slice(0,300);
  return `📩 Llegó un correo importante${account==='university'?' a tu cuenta de la facultad':''}.\nDe: ${clean(sender)||'(sin remitente)'}\nAsunto: ${clean(subject)||'(sin asunto)'}`;
}
const HOUR=3600000;
const LEASE='10 minutes';
// Failure backoff (5, 10, 20, 40 min) capped at the hourly cadence; reconnect-type errors also wait at most an hour.
const retryMs=(failures:number)=>Math.min(HOUR,5*60000*2**Math.max(0,failures-1));
const errorCode=(error:unknown)=>{
  const code=error instanceof Error?(('code' in error&&typeof error.code==='string')?error.code:error.message):'unknown';
  return safeErrorCode(code);
};

/**
 * Hourly per-user checks (Gmail per account, Calendar, notes) plus queuing of due reminders.
 * Each task has a lease, so two processes never run the same check at once; a failed run keeps its cursor.
 * Supabase pg_cron queues due reminders on its own and wakes this runner when there is work.
 */
export class AutomationRunner {
  private running:Promise<void>|undefined;
  private log:(entry:Record<string,unknown>)=>void;
  private threshold:number;
  constructor(private db:Database,private deps:AutomationDeps,log:(entry:Record<string,unknown>)=>void=()=>{},
    private options:{failureThreshold?:number;alertsEnabled?:boolean;adminOwnerId?:string}={}) {
    this.log=entry=>log(safeLogRecord(entry));
    this.threshold=options.failureThreshold??3;
    if(!Number.isSafeInteger(this.threshold)||this.threshold<1||this.threshold>100)throw new Error('invalid_failure_threshold');
    if(options.alertsEnabled&&!options.adminOwnerId)throw new Error('failure_alert_admin_required');
  }
  /** Coalesces concurrent kicks (poll timer and wake endpoint) into one pass. */
  kick():Promise<void> {
    this.running??=this.runOnce().catch(error=>this.log({code:'automation_pass_failed',error:errorCode(error)})).finally(()=>{this.running=undefined;});
    return this.running;
  }
  async runOnce():Promise<void> {
    const owners=(await this.db.query('SELECT owner_id FROM nexo.automation_owners()')).rows.map(r=>String(r.owner_id));
    for(const owner of owners) {
      try {await this.forOwner(owner);} catch(error) {this.log({code:'automation_owner_failed',error:errorCode(error)});}
    }
  }
  private tasksFor(client:Queryable,owner:string):Promise<AutomationTask[]> {
    return (async()=>{
      const tasks:AutomationTask[]=[];
      if(this.deps.gmail)for(const r of (await client.query('SELECT account FROM nexo.gmail_connections WHERE owner_id=$1',[owner])).rows)
        if(r.account==='personal'||r.account==='university')tasks.push(`gmail.${r.account}`);
      const hasCalendar=!!this.deps.calendar&&(await client.query('SELECT 1 FROM nexo.calendar_connections WHERE owner_id=$1',[owner])).rows.length>0;
      if(hasCalendar)tasks.push('calendar');
      if(this.deps.notes&&(await client.query('SELECT 1 FROM nexo.notes_connections WHERE owner_id=$1',[owner])).rows.length)tasks.push('notes');
      if(hasCalendar&&this.deps.summary&&(await client.query(`SELECT 1 FROM nexo.channel_identities i
        JOIN nexo.channel_connections c ON c.id=i.connection_id
        WHERE i.owner_id=$1 AND i.status='active' AND c.status='active' AND c.channel='whatsapp' LIMIT 1`,[owner])).rows.length)tasks.push('summary.morning');
      return tasks;
    })();
  }
  async forOwner(owner:string):Promise<string[]> {
    const done:string[]=[];
    await asUser(this.db,owner,async client=>{
      await client.query('SELECT nexo.enqueue_due_reminders($1)',[owner]);
      const tasks=await this.tasksFor(client,owner);
      const timezone=safeZone(String((await client.query('SELECT timezone FROM nexo.assistant_settings WHERE owner_id=$1',[owner])).rows[0]?.timezone??'UTC'));
      for(const task of tasks)await client.query('INSERT INTO nexo.automation_runs(owner_id,task,next_run_at) VALUES($1,$2,$3) ON CONFLICT DO NOTHING',[
        owner,task,task==='summary.morning'?nextMorning(new Date(),timezone):new Date(),
      ]);
      await client.query('DELETE FROM nexo.automation_runs WHERE owner_id=$1 AND NOT(task=ANY($2::text[]))',[owner,tasks]);
    });
    for(let i=0;i<5;i++) {
      // Scalar subquery: evaluated once, so a claim leases exactly one task. As a join (UPDATE ... FROM (subquery)), real
      // PostgreSQL rescanned it per row and SKIP LOCKED returned the next task each time: every due task got leased
      // but only the first ran (production 2026-11-19).
      const claimed=await asUser(this.db,owner,async client=>(await client.query(`UPDATE nexo.automation_runs r SET lease_until=now()+interval '${LEASE}',lease_token=gen_random_uuid()
        WHERE r.owner_id=$1 AND r.task=(SELECT task FROM nexo.automation_runs WHERE owner_id=$1 AND next_run_at<=now() AND (lease_until IS NULL OR lease_until<now())
          ORDER BY next_run_at,task LIMIT 1 FOR UPDATE SKIP LOCKED) RETURNING r.task,r.lease_token,r.failures`,[owner])).rows[0]);
      if(!claimed)break;
      const task=String(claimed.task) as AutomationTask;let failure:string|undefined;
      try {await this.run(owner,task);} catch(error) {failure=errorCode(error);}
      const nextRun=await this.nextRun(owner,task,failure,Number(claimed.failures)+1);
      const released=await asUser(this.db,owner,client=>client.query(`UPDATE nexo.automation_runs SET lease_until=NULL,lease_token=NULL,last_run_at=now(),
        last_status=$4,last_error=CASE WHEN $4='failed' THEN $5 ELSE last_error END,
        last_success_at=CASE WHEN $4='ok' THEN now() ELSE last_success_at END,
        last_failure_at=CASE WHEN $4='failed' THEN now() ELSE last_failure_at END,
        failures=CASE WHEN $4='ok' THEN 0 ELSE failures+1 END,
        next_run_at=$6
        WHERE owner_id=$1 AND task=$2 AND lease_token=$3 RETURNING task,failures,last_failure_at`,
      [owner,task,claimed.lease_token,failure?'failed':'ok',failure??null,nextRun]));
      // The lease expired and another pass took the task: its result was not recorded here.
      if(!released.rows.length)this.log({code:'automation_lease_lost',task});
      if(released.rows.length&&failure&&Number(released.rows[0]!.failures)===this.threshold) {
        this.log({code:'automation_failed',task,error:failure,failures:this.threshold});
        if(this.options.alertsEnabled) {
          try {await this.alertAdmin(owner,task,String(claimed.lease_token));}
          catch {this.log({code:'automation_alert_skipped',task,error:'unknown'});}
        }
      }
      this.log({code:'automation_task',task,status:failure?'failed':'ok',...(failure?{error:failure}:{})});
      done.push(`${task}:${failure?'failed':'ok'}`);
    }
    return done;
  }
  private async nextRun(owner:string,task:AutomationTask,failure:string|undefined,failures:number):Promise<Date> {
    const now=new Date();
    if(task!=='summary.morning')return new Date(now.getTime()+(failure?retryMs(failures):HOUR));
    const timezone=await asUser(this.db,owner,async client=>safeZone(String((await client.query('SELECT timezone FROM nexo.assistant_settings WHERE owner_id=$1',[owner])).rows[0]?.timezone??'UTC')));
    if(!failure)return nextMorning(now,timezone);
    const noon=zonedInstant(localDay(now,timezone),'12:00',timezone),retry=new Date(now.getTime()+retryMs(failures));
    return now.getTime()>=noon.getTime()||retry.getTime()>=noon.getTime()?zonedInstant(nextDay(localDay(now,timezone)),'10:00',timezone):retry;
  }
  /** Opt-in only. Ordinary outbox policy still enforces consent, the 24 h window and Meta's free budget. */
  private async alertAdmin(owner:string,task:AutomationTask,episode:string) {
    const admin=this.options.adminOwnerId!;
    await asUser(this.db,admin,async client=>{
      if(!(await metaStatus(client,admin)).is_admin) {this.log({code:'automation_alert_skipped',reason:'no_admin',task});return;}
      const window=await whatsappWindow(client,admin);
      if(!window) {this.log({code:'automation_alert_skipped',reason:'window_closed',task});return;}
      await client.query('SELECT nexo.enqueue_notification($1,$2,$3,$4)',[admin,
        `automation:failed:${owner}:${task}:${episode}`,
        `⚠️ Nexo: una revisión programada (${task}) falló ${this.threshold} veces seguidas. Revisá el diagnóstico de operaciones.`,window]);
    });
  }
  private async run(owner:string,task:AutomationTask):Promise<void> {
    if(task==='summary.morning') {
      const status=await this.deps.summary!.forMorning(owner,new Date());
      this.log({code:'morning_summary',status});
      return;
    }
    if(task.startsWith('gmail.')) {
      const account=task==='gmail.personal'?'personal':'university';
      // After the monthly Meta cut-off, a check whose only purpose is alerting is skipped (cursor untouched).
      if(await asUser(this.db,owner,client=>metaSuspended(client,owner)))return;
      const review=await this.deps.gmail!.reviewImportant(owner,account,async(client,alert)=>{
        await client.query('SELECT nexo.enqueue_notification($1,$2,$3,$4)',[owner,`gmail:${account}:${alert.messageId.slice(0,150)}`,
          gmailAlertText(account,alert.sender,alert.subject),new Date(Date.now()+72*HOUR)]);
      });
      // Counts only (no sender or subject): why a pass produced no alert.
      this.log({code:'gmail_review',account,mode:review?.mode,seen:review?.seen??0,alerts:review?.alerts.length??0,skipped:review?.skipped??{}});
      return;
    }
    if(task==='calendar') {
      await asUser(this.db,owner,async client=>{
        await this.deps.calendar!.syncFor(client,owner);
        await this.deps.reminders?.syncCalendar(client,owner);
      });
      return;
    }
    // Notes: incremental poll; external changes are recorded (paths only) for the summary and «¿qué cambió?».
    await this.deps.notes!.review(owner);
  }
}
