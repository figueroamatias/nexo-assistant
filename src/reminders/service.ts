import { createHash } from 'node:crypto';
import type { ActionDraft,AssistantContext } from '../assistant/contracts.js';
import { CalendarError } from '../calendar/http.js';
import { minutes } from '../calendar/drafts.js';
import { when } from '../calendar/service.js';
import { asUser,type Database,type Queryable } from '../providers/database.js';
import { humanBefore,humanMinutes,localIso,localWhen,zonedInstant } from '../automations/time.js';

export class ReminderError extends CalendarError {}
export const reminderMessages:Record<string,string>={
  invalid:'Los datos del recordatorio son inválidos. Revisá la fecha y los avisos (hasta 5, de hasta 28 días antes).',
  past:'Esa fecha ya pasó o todos los avisos quedarían en el pasado. Decime otra fecha o avisos más cercanos.',
  missing:'No encontré ese recordatorio activo. Pedime la lista de recordatorios.',
  conflict:'La propuesta ya fue procesada o el recordatorio cambió. No la repetiré automáticamente.',
  permission:'No pude confirmar la operación. No hice ningún cambio.',
};
export const reminderRef=(id:string)=>` [ref recordatorio: ${id}]`;
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const instant=/^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2})(?::\d{2}(?:\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})$/;
const MAX_AHEAD=2*366*86400000;
/** Database timestamps come back as Date (or ISO text); String(Date) would drop the milliseconds. */
const toDate=(value:unknown)=>value instanceof Date?new Date(value.getTime()):new Date(String(value));

/** Reminder notification text; built when the reminder is confirmed, sent later by SQL as is. */
export function reminderBody(title:string,due:Date,before:number,timezone:string):string {
  return `⏰ Recordatorio: ${title} — ${localWhen(due,timezone)}${before>0?` (faltan ${humanMinutes(before)})`:''}.`.slice(0,1000);
}
async function timezoneOf(client:Queryable,owner:string) {
  return String((await client.query('SELECT timezone FROM nexo.assistant_settings WHERE owner_id=$1',[owner])).rows[0]?.timezone??'UTC');
}
/** Cancels a reminder notification and, if it was already queued and not sent yet, its outgoing message. */
async function cancelNotification(client:Queryable,owner:string,reminderId:string,minutesBefore:number,code:string) {
  // The stopped message releases its key, so a notice at the same time later (event moved back) is queued again.
  await client.query(`UPDATE nexo.outgoing_messages o SET status=CASE WHEN o.status='sending' THEN 'unknown' ELSE 'failed' END,
    error_code=$4,notification_key=o.notification_key||':x'||replace(o.id::text,'-','') FROM nexo.reminder_notifications n
    WHERE n.owner_id=$1 AND n.reminder_id=$2 AND n.minutes_before=$3 AND o.owner_id=n.owner_id AND o.id=n.outgoing_id AND o.status IN ('pending','blocked','sending')`,[owner,reminderId,minutesBefore,code]);
  // A queued notification is marked cancelled only if its message was stopped here (never one already sent).
  await client.query(`UPDATE nexo.reminder_notifications n SET status='cancelled' WHERE n.owner_id=$1 AND n.reminder_id=$2 AND n.minutes_before=$3
    AND (n.status='pending' OR n.status='queued' AND (n.outgoing_id IS NULL OR EXISTS(SELECT 1 FROM nexo.outgoing_messages o
      WHERE o.owner_id=n.owner_id AND o.id=n.outgoing_id AND o.status IN ('failed','unknown') AND o.error_code=$4)))`,[owner,reminderId,minutesBefore,code]);
}
/** Cancels every notification of a reminder (cancelled reminder or event), including queued messages not sent yet. */
export async function cancelNotifications(client:Queryable,owner:string,reminderId:string,code:string) {
  const rows=(await client.query(`SELECT minutes_before FROM nexo.reminder_notifications WHERE owner_id=$1 AND reminder_id=$2 AND status IN ('pending','queued') ORDER BY minutes_before FOR UPDATE`,[owner,reminderId])).rows;
  for(const r of rows)await cancelNotification(client,owner,reminderId,Number(r.minutes_before),code);
}
/**
 * Reconciles the notifications of a reminder with its current time and offsets, in the caller's transaction.
 * - A notification whose time did not change is kept as is, even when it is overdue and not sent yet: the cron
 *   delivers it late (marked as such) or discards it if the event already passed. The hourly sync never drops it.
 * - A notification whose time changed or that is no longer wanted is cancelled, together with its queued message
 *   if it was not sent yet, and the new one is written: the old and the new notice never both go out.
 * - New notifications whose time already passed are skipped (the preview says so).
 * Rows are locked first so the cron cannot queue an old notification while it is being replaced.
 */
export async function schedule(client:Queryable,owner:string,id:string,title:string,due:Date,before:number[],timezone:string,now:Date,
  bodyFor:(minutesBefore:number)=>string=(m)=>reminderBody(title,due,m,timezone)) {
  const current=(await client.query(`SELECT minutes_before,notify_at,status,body FROM nexo.reminder_notifications WHERE owner_id=$1 AND reminder_id=$2
    AND status IN ('pending','queued') ORDER BY minutes_before FOR UPDATE`,[owner,id])).rows;
  const kept=new Set<number>();
  for(const row of current) {
    const m=Number(row.minutes_before);
    if(before.includes(m)&&toDate(row.notify_at).getTime()===due.getTime()-m*60000
      &&(row.status==='pending'||row.body===bodyFor(m))) {kept.add(m);continue;}
    await cancelNotification(client,owner,id,m,'reminder_replaced');
  }
  for(const m of before) {
    const at=new Date(due.getTime()-m*60000),body=bodyFor(m);
    if(kept.has(m)) {
      await client.query(`UPDATE nexo.reminder_notifications SET body=$4 WHERE owner_id=$1 AND reminder_id=$2 AND minutes_before=$3 AND status='pending'`,[owner,id,m,body]);
      continue;
    }
    if(at.getTime()<=now.getTime())continue;
    await client.query(`INSERT INTO nexo.reminder_notifications(owner_id,reminder_id,minutes_before,notify_at,body) VALUES($1,$2,$3,$4,$5)
      ON CONFLICT(reminder_id,minutes_before) DO UPDATE SET notify_at=excluded.notify_at,body=excluded.body,status='pending',outgoing_id=NULL,queued_at=NULL`,
    [owner,id,m,at,body]);
  }
}

/** Agent reminders delivered over WhatsApp. Every write goes through the engine's preview and confirmation. */
export class RemindersService {
  constructor(readonly db:Database,private now:()=>Date=()=>new Date()) {}
  /** «2026-12-07T09:00:00-03:00» or a day («2026-12-07», at 09:00 local). */
  private due(value:string,timezone:string):Date {
    const date=/^\d{4}-\d{2}-\d{2}$/.test(value)?zonedInstant(value,'09:00',timezone):instant.test(value)?new Date(value):undefined;
    if(!date||!Number.isFinite(date.getTime()))throw new ReminderError('invalid');
    if(date.getTime()<=this.now().getTime()||date.getTime()-this.now().getTime()>MAX_AHEAD)throw new ReminderError('past');
    return date;
  }
  private before(value:string|undefined):number[] {
    try {return value===undefined||value.trim()===''?[0]:minutes(value);} catch {throw new ReminderError('invalid');}
  }
  private async existing(client:Queryable,owner:string,id:string|undefined) {
    if(!id||!uuid.test(id))throw new ReminderError('missing');
    const row=(await client.query(`SELECT id,title,due_at,updated_at FROM nexo.reminders WHERE owner_id=$1 AND id=$2 AND status='active' AND source='manual'`,[owner,id])).rows[0];
    if(!row)throw new ReminderError('missing');
    const before=(await client.query(`SELECT minutes_before FROM nexo.reminder_notifications WHERE owner_id=$1 AND reminder_id=$2 AND status<>'cancelled' ORDER BY minutes_before DESC`,[owner,id])).rows.map(r=>Number(r.minutes_before));
    return {id:String(row.id),title:String(row.title),due:toDate(row.due_at),version:new Date(String(row.updated_at)).toISOString(),before};
  }
  async prepare(client:Queryable,ctx:AssistantContext,draft:ActionDraft):Promise<ActionDraft> {
    const f={...draft.fields};const timezone=await timezoneOf(client,ctx.userId);
    if(f.title!==undefined&&(!f.title.trim()||f.title.length>300||/[\r\n]/.test(f.title)))throw new ReminderError('invalid');
    if(draft.type==='reminder.create') {
      if(!f.title||!f.due)return {...draft,fields:f};
      const due=this.due(f.due,timezone),before=this.before(f.before);
      const upcoming=before.filter(m=>due.getTime()-m*60000>this.now().getTime());
      if(!upcoming.length)throw new ReminderError('past');
      f._schedule=`${localWhen(due,timezone)}; avisos: ${humanBefore(upcoming)}${upcoming.length<before.length?' (los que ya pasaron se omiten)':''}`;
      return {...draft,fields:f};
    }
    const current=await this.existing(client,ctx.userId,f.reminderId);
    f._version=current.version;
    f._summary=`${current.title} — ${localWhen(current.due,timezone)}; avisos: ${humanBefore(current.before)}`;
    if(draft.type==='reminder.update') {
      const due=f.due?this.due(f.due,timezone):current.due,before=f.before!==undefined?this.before(f.before):current.before;
      const upcoming=before.filter(m=>due.getTime()-m*60000>this.now().getTime());
      if(!upcoming.length)throw new ReminderError('past');
      f._schedule=`${localWhen(due,timezone)}; avisos: ${humanBefore(upcoming)}`;
    }
    return {...draft,fields:f};
  }
  async execute(ctx:AssistantContext,draft:ActionDraft,key:string):Promise<{text:string;stored:string}> {
    return asUser(this.db,ctx.userId,async client=>{
      // Additional boundary: only a durable confirmation claimed by the engine can write.
      const claim=(await client.query(`SELECT id FROM nexo.assistant_operations WHERE owner_id=$1 AND conversation_id=$2
        AND idempotency_key=$3 AND status='executing' AND draft=$4::jsonb FOR UPDATE`,[ctx.userId,ctx.conversationId,key,JSON.stringify(draft)])).rows[0];
      if(!claim)throw new ReminderError('permission');
      const f=draft.fields;const timezone=await timezoneOf(client,ctx.userId);const now=this.now();
      if(draft.type==='reminder.create') {
        if(!f.title||!f.due)throw new ReminderError('invalid');
        const due=this.due(f.due,timezone),before=this.before(f.before);
        const operation=createHash('sha256').update(`${ctx.userId}:${key}`).digest('hex');
        const row=(await client.query(`INSERT INTO nexo.reminders(owner_id,source,operation_key,title,due_at) VALUES($1,'manual',$2,$3,$4)
          ON CONFLICT(owner_id,operation_key) WHERE operation_key IS NOT NULL DO NOTHING RETURNING id`,[ctx.userId,operation,f.title,due])).rows[0];
        if(!row)throw new ReminderError('conflict');
        await schedule(client,ctx.userId,String(row.id),f.title,due,before,timezone,now);
        const text=`Listo, te voy a avisar por WhatsApp: ${f.title}, ${localWhen(due,timezone)} (${humanBefore(before.filter(m=>due.getTime()-m*60000>now.getTime()))}). Los avisos llegan dentro de las 24 horas desde tu último mensaje; si no, te llegan cuando vuelvas a escribir.`;
        return {text,stored:text+reminderRef(String(row.id))};
      }
      const current=await this.existing(client,ctx.userId,f.reminderId);
      if(current.version!==f._version)throw new ReminderError('conflict');
      if(draft.type==='reminder.cancel') {
        await client.query(`UPDATE nexo.reminders SET status='cancelled',updated_at=now() WHERE owner_id=$1 AND id=$2`,[ctx.userId,current.id]);
        await cancelNotifications(client,ctx.userId,current.id,'reminder_cancelled');
        const text=`Cancelé el recordatorio: ${current.title}.`;
        return {text,stored:text+reminderRef(current.id)};
      }
      const title=f.title??current.title,due=f.due?this.due(f.due,timezone):current.due,before=f.before!==undefined?this.before(f.before):current.before;
      await client.query(`UPDATE nexo.reminders SET title=$3,due_at=$4,updated_at=now() WHERE owner_id=$1 AND id=$2`,[ctx.userId,current.id,title,due]);
      await schedule(client,ctx.userId,current.id,title,due,before,timezone,now);
      const text=`Actualicé el recordatorio: ${title}, ${localWhen(due,timezone)} (${humanBefore(before.filter(m=>due.getTime()-m*60000>now.getTime()))}).`;
      return {text,stored:text+reminderRef(current.id)};
    });
  }
  async list(client:Queryable,owner:string):Promise<{text:string;stored:string}> {
    const timezone=await timezoneOf(client,owner);
    const rows=(await client.query(`SELECT r.id,r.title,r.due_at,r.source,array_remove(array_agg(n.minutes_before ORDER BY n.minutes_before DESC) FILTER (WHERE n.status NOT IN ('cancelled','expired')),NULL) AS before
      FROM nexo.reminders r LEFT JOIN nexo.reminder_notifications n ON n.owner_id=r.owner_id AND n.reminder_id=r.id
      WHERE r.owner_id=$1 AND r.status='active' AND r.due_at>$2::timestamptz-interval '1 hour' GROUP BY r.id ORDER BY r.due_at LIMIT 30`,[owner,this.now()])).rows;
    if(!rows.length)return {text:'No tenés recordatorios pendientes.',stored:'No tenés recordatorios pendientes.'};
    const lines=rows.map(r=>`- ${localWhen(new Date(String(r.due_at)),timezone).replace(/^./,c=>c.toUpperCase())} · ${String(r.title)} (${humanBefore((r.before as number[]|null)??[])})${r.source==='calendar'?' · de Calendar':''}`);
    return {text:lines.join('\n'),stored:rows.map((r,i)=>lines[i]+(r.source==='manual'?reminderRef(String(r.id)):'')).join('\n')};
  }
  /**
   * Active manual reminders for the model's context (soonest first): reference, title, local due time and offsets.
   * With them the model edits or cancels directly instead of asking for the list first (production 2026-11-21).
   */
  async context(client:Queryable,owner:string,limit=10):Promise<Array<{reminderId:string;title:string;due:string;before:string}>> {
    const timezone=await timezoneOf(client,owner);
    const rows=(await client.query(`SELECT r.id,r.title,r.due_at,array_remove(array_agg(n.minutes_before ORDER BY n.minutes_before DESC) FILTER (WHERE n.status IN ('pending','queued')),NULL) AS before
      FROM nexo.reminders r LEFT JOIN nexo.reminder_notifications n ON n.owner_id=r.owner_id AND n.reminder_id=r.id
      WHERE r.owner_id=$1 AND r.status='active' AND r.source='manual' AND r.due_at>$3::timestamptz-interval '1 hour' GROUP BY r.id ORDER BY r.due_at,r.id LIMIT $2`,[owner,Math.max(1,Math.min(50,limit)),this.now()])).rows;
    return rows.map(r=>({reminderId:String(r.id),title:String(r.title).slice(0,120),due:localIso(toDate(r.due_at),timezone),before:((r.before as number[]|null)??[]).join(',')}));
  }
  /** Reminders due today for the daily summary. */
  async today(client:Queryable,owner:string,start:Date,end:Date):Promise<string[]> {
    const timezone=await timezoneOf(client,owner);
    return (await client.query(`SELECT title,due_at FROM nexo.reminders WHERE owner_id=$1 AND status='active' AND source='manual' AND due_at>=$2 AND due_at<$3 ORDER BY due_at LIMIT 10`,[owner,start,end])).rows
      .map(r=>`${localWhen(new Date(String(r.due_at)),timezone).split(', ')[1]} ${String(r.title)}`);
  }
  /**
   * Calendar agent reminders (agentReminders, minutes before start) become reminders with WhatsApp notifications.
   * Runs after each Calendar write and after the hourly sync; moved or cancelled events update or cancel them.
   */
  async syncCalendar(client:Queryable,owner:string):Promise<number> {
    const timezone=await timezoneOf(client,owner);const now=this.now();let changed=0;
    const events=(await client.query(`SELECT event_id,event,agent_reminders FROM nexo.calendar_events WHERE owner_id=$1
      AND (jsonb_array_length(agent_reminders)>0 OR event_id IN (SELECT source_ref FROM nexo.reminders WHERE owner_id=$1 AND source='calendar' AND status='active'))`,[owner])).rows;
    for(const row of events) {
      const event=row.event as {status?:string;summary?:string;start?:{dateTime?:string;date?:string}};
      const before=Array.isArray(row.agent_reminders)?(row.agent_reminders as number[]).filter(n=>Number.isSafeInteger(n)&&n>=0&&n<=60480):[];
      const start=event.start?.dateTime?new Date(event.start.dateTime):event.start?.date?zonedInstant(event.start.date,'00:00',timezone):undefined;
      const existing=(await client.query(`SELECT id,due_at,title FROM nexo.reminders WHERE owner_id=$1 AND source='calendar' AND source_ref=$2`,[owner,row.event_id])).rows[0];
      if(event.status==='cancelled'||!start||!before.length||start.getTime()<=now.getTime()) {
        if(existing&&(event.status==='cancelled'||!before.length)) {
          await client.query(`UPDATE nexo.reminders SET status='cancelled',updated_at=now() WHERE owner_id=$1 AND id=$2 AND status='active'`,[owner,existing.id]);
          await cancelNotifications(client,owner,String(existing.id),'reminder_cancelled');
          changed++;
        }
        continue;
      }
      const title=(event.summary??'Evento de Calendar').replace(/[\r\n]/g,' ').slice(0,300)||'Evento de Calendar';
      const id=existing?String(existing.id):String((await client.query(`INSERT INTO nexo.reminders(owner_id,source,source_ref,title,due_at) VALUES($1,'calendar',$2,$3,$4) RETURNING id`,[owner,row.event_id,title,start])).rows[0]!.id);
      await client.query(`UPDATE nexo.reminders SET title=$3,due_at=$4,status='active',updated_at=now() WHERE owner_id=$1 AND id=$2`,[owner,id,title,start]);
      // Calendar events have their own phrasing (all-day events show «todo el día»).
      await schedule(client,owner,id,title,start,before,timezone,now,m=>
        `⏰ Recordatorio: ${title} — ${when(event as Parameters<typeof when>[0],timezone)}${m>0?` (faltan ${humanMinutes(m)})`:''}.`.slice(0,1000));
      changed++;
    }
    return changed;
  }
}
