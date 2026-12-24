import { asUser,type Database,type Queryable } from '../providers/database.js';
import type { CalendarService } from '../calendar/service.js';
import type { RemindersService } from '../reminders/service.js';
import type { DailySummaryPort } from '../tasks/worker.js';
import { metaSuspended } from '../services/meta-budget.js';
import { localDay,localWhen,nextDay,nextMonday,safeZone,shiftDay,zonedInstant } from './time.js';
import { whatsappWindow } from './window.js';

export type MorningSummaryStatus='sent'|'skipped'|'deferred';

const cleanSubject=(value:unknown)=>String(value??'').replace(/[\r\n\p{Cc}]/gu,' ').replace(/\s+/g,' ').trim().slice(0,80)||'(sin asunto)';
const important=(line:string)=>{
  const plain=line.normalize('NFD').replace(/\p{M}/gu,'').toLowerCase();
  return /(^|[^\p{L}\p{N}])(final(?:es)?|parcial(?:es)?|entrega(?:s)?|examen(?:es)?)(?=$|[^\p{L}\p{N}])/u.test(plain)
    || /prioridad:\s*alta/u.test(plain);
};

/** Deterministic daily summary shared by the 10:00 task and the first message of the local day. */
export class DailySummary implements DailySummaryPort {
  constructor(private db:Database,private deps:{calendar?:CalendarService;reminders?:RemindersService}={}) {}

  async compose(owner:string,at:Date,options:{week?:boolean}={}):Promise<string> {
    return asUser(this.db,owner,client=>this.composeWith(client,owner,at,options));
  }

  async forFirstMessage(owner:string,receivedAt:Date):Promise<string|undefined> {
    return asUser(this.db,owner,async client=>{
      const timezone=await this.timezone(client,owner),today=localDay(receivedAt,timezone);
      if(!await this.claim(client,owner,today))return undefined;
      return this.composeWith(client,owner,receivedAt,{week:this.isSunday(today)});
    });
  }

  /** Runs only while Meta's 24 h window is open. A closed window leaves the shared daily mark untouched. */
  async forMorning(owner:string,at:Date):Promise<MorningSummaryStatus> {
    return asUser(this.db,owner,async client=>{
      if(await metaSuspended(client,owner))return 'deferred';
      const timezone=await this.timezone(client,owner),today=localDay(at,timezone);
      if(at.getTime()>=zonedInstant(today,'12:00',timezone).getTime())return 'deferred';
      if(!await whatsappWindow(client,owner,at))return 'deferred';
      if(!await this.claim(client,owner,today))return 'skipped';
      const body=await this.composeWith(client,owner,at,{week:this.isSunday(today)});
      await client.query('SELECT nexo.enqueue_notification($1,$2,$3,$4)',[
        owner,`summary:morning:${today}`,body,zonedInstant(nextDay(today),'00:00',timezone),
      ]);
      return 'sent';
    });
  }

  private async timezone(client:Queryable,owner:string):Promise<string> {
    return safeZone(String((await client.query('SELECT timezone FROM nexo.assistant_settings WHERE owner_id=$1',[owner])).rows[0]?.timezone??'UTC'));
  }
  private isSunday(day:string):boolean {return new Date(`${day}T12:00:00Z`).getUTCDay()===0;}
  private async claim(client:Queryable,owner:string,day:string):Promise<boolean> {
    const claimed=await client.query(`UPDATE nexo.assistant_settings SET last_summary_on=$2::date
      WHERE owner_id=$1 AND (last_summary_on IS NULL OR last_summary_on<$2::date) RETURNING owner_id`,[owner,day]);
    return claimed.rows.length===1;
  }

  private async composeWith(client:Queryable,owner:string,at:Date,options:{week?:boolean}):Promise<string> {
    const timezone=await this.timezone(client,owner),today=localDay(at,timezone);
    const start=zonedInstant(today,'00:00',timezone),end=zonedInstant(nextDay(today),'00:00',timezone);
    const day=localWhen(at,timezone).split(', ')[0];
    const lines=[`☀️ Buen día, ${day}`];let hasAgenda=false;
    if(this.deps.calendar) {
      let agenda:string;
      try {
        const out=await this.deps.calendar.query(client,{userId:owner,identityId:'',conversationId:''},{type:'calendar.list',fields:{start:start.toISOString(),end:end.toISOString(),timezone}});
        agenda=typeof out==='string'?out:out.text;
      } catch {agenda='No pude consultar la agenda.';}
      hasAgenda=!/^No hay eventos/.test(agenda);
      if(hasAgenda)lines.push(`📅 Agenda:\n${agenda.split('\n').slice(0,12).join('\n')}`);
    }
    const reminders=this.deps.reminders?await this.deps.reminders.today(client,owner,start,end):[];
    if(reminders.length)lines.push(`⏰ Recordatorios:\n${reminders.map(r=>`- ${r}`).join('\n')}`);
    if(!hasAgenda&&!reminders.length)lines.push('📅⏰ Sin eventos ni recordatorios para hoy.');

    const since=new Date(at.getTime()-86400000);
    const count=Number((await client.query('SELECT count(*)::int AS n FROM nexo.gmail_alerts WHERE owner_id=$1 AND created_at>$2',[owner,since])).rows[0]?.n??0);
    const subjects=(await client.query(`SELECT account,subject FROM nexo.gmail_alerts WHERE owner_id=$1 AND created_at>$2
      ORDER BY created_at DESC,message_id DESC LIMIT 5`,[owner,since])).rows;
    lines.push(`📩 Correos importantes: ${count}.`);
    if(subjects.length)lines.push(subjects.map(row=>`- ${cleanSubject(row.subject)}${row.account==='university'?' (facultad)':''}`).join('\n'));

    const notes=Number((await client.query(`SELECT count(DISTINCT path)::int AS n FROM nexo.notes_changes
      WHERE owner_id=$1 AND detected_at>$2`,[owner,since])).rows[0]?.n??0);
    if(notes)lines.push(`📝 Notas cambiadas fuera de Nexo: ${notes}.`);

    if(options.week&&this.deps.calendar) {
      const monday=nextMonday(today),after=shiftDay(monday,7);
      try {
        const out=await this.deps.calendar.query(client,{userId:owner,identityId:'',conversationId:''},{type:'calendar.list',fields:{
          start:zonedInstant(monday,'00:00',timezone).toISOString(),end:zonedInstant(after,'00:00',timezone).toISOString(),timezone,
        }});
        const text=typeof out==='string'?out:out.text;
        const selected=text.split('\n').filter(line=>line.startsWith('- ')&&important(line)).slice(0,15);
        const fmt=(dayValue:string)=>{const [,month,date]=dayValue.split('-');return `${date}/${month}`;};
        lines.push(`🗓️ Semana que viene (lun ${fmt(monday)} – dom ${fmt(shiftDay(monday,6))})${selected.length?`:\n${selected.join('\n')}`:': sin finales, parciales, entregas, exámenes ni eventos de prioridad alta.'}`);
      } catch {lines.push('🗓️ Semana que viene: no pude consultar la agenda.');}
    }
    const text=lines.join('\n');
    return text.length<=3500?text:`${text.slice(0,3497)}…`;
  }
}
