import { createHash } from 'node:crypto';
import type { ActionDraft,ActionPort,AssistantContext,CalendarQuery,CalendarReadResult } from '../assistant/contracts.js';
import { asUser,type Queryable } from '../providers/database.js';
import { CalendarOAuth } from './oauth.js';
import { CalendarError,calendarMessage,eventSchema,pageSchema,type CalendarEvent } from './http.js';
import { createItems,eventBody,minutes,recurrenceCount,validateCalendarDraft,validCalendarInstant } from './drafts.js';
import { categorize } from './categories.js';
import { humanBefore,localDay,nextDay,zonedInstant } from '../automations/time.js';
import { BULK_MAX_EVENTS,BULK_MAX_LIST_CHARS,fingerprint,parseSelection,titleMatches,type BulkSelection } from './bulk-delete.js';
import type { ReadCalendar } from './calendars.js';

const base='https://www.googleapis.com/calendar/v3/calendars/primary/events';
const eventUrl=(calendarId:string,id:string)=>`${eventsUrl(calendarId)}/${encodeURIComponent(id)}`;
const generatedId=(owner:string,key:string)=>createHash('sha256').update(`${owner}:${key}`).digest('hex');
/** «jueves 19/11, 15:30 a 16:30» or «sábado 21/11, todo el día», in the user's zone. */
export function when(event:Pick<CalendarEvent,'start'|'end'>,timezone:string):string {
  const zone=(()=>{try {new Intl.DateTimeFormat('es',{timeZone:timezone});return timezone;}catch{return 'UTC';}})();
  const day=(d:Date,tz:string)=>{
    const p=Object.fromEntries(new Intl.DateTimeFormat('es-AR',{timeZone:tz,weekday:'long',day:'2-digit',month:'2-digit'}).formatToParts(d).map(x=>[x.type,x.value]));
    return `${p.weekday} ${p.day}/${p.month}`;
  };
  const hour=(d:Date)=>new Intl.DateTimeFormat('es-AR',{timeZone:zone,hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).format(d);
  if(event.start?.date)return `${day(new Date(`${event.start.date}T12:00:00Z`),'UTC')}, todo el día`;
  if(!event.start?.dateTime)return 'fecha sin definir';
  const start=new Date(event.start.dateTime),end=event.end?.dateTime?new Date(event.end.dateTime):undefined;
  const sameDay=end&&day(start,zone)===day(end,zone);
  return `${day(start,zone)}, ${hour(start)}${end?sameDay?` a ${hour(end)}`:` al ${day(end,zone)} ${hour(end)}`:''}`;
}
/** History-only reference: the engine strips it before any replay to the user. */
export const ref=(id:string)=>` [ref evento: ${id}]`;
function link(event:CalendarEvent):string {
  if(!event.htmlLink)return '';
  const url=new URL(event.htmlLink);
  return url.protocol==='https:'&&['www.google.com','calendar.google.com'].includes(url.hostname)?`\n${url.toString()}`:'';
}

const eventsUrl=(calendarId:string)=>calendarId==='primary'?base:`https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(calendarId)}/events`;
interface Source extends ReadCalendar {primary:boolean;writable:boolean}
/**
 * Writes (create, edit, delete, lookup for edits) touch the primary calendar only. Reads (list, agenda, free time, daily
 * summary) also cover the configured extra calendars; each event names its calendar when there is more than one.
 * No attendee invitations, colors or outbound messages.
 */
export class CalendarService implements ActionPort {
  private writableNames:Set<string>;
  constructor(readonly oauth:CalendarOAuth,private readonly extra:ReadCalendar[]=[],writable:string[]=[],private readonly now:()=>Date=()=>new Date()) {
    this.writableNames=new Set(writable.map(name=>name.toLocaleLowerCase('es')));
    if(this.writableNames.has('familia')||writable.some(name=>!extra.some(calendar=>calendar.name.toLocaleLowerCase('es')===name.toLocaleLowerCase('es'))))throw new Error('invalid_writable_calendars');
  }
  private get sources():Source[] {return [{name:'Principal',id:'primary',timedAlwaysBusy:false,primary:true,writable:true},...this.extra.map(c=>({...c,primary:false,writable:this.writableNames.has(c.name.toLocaleLowerCase('es'))}))];}
  private writable(name:string|undefined):Source {
    const wanted=(name??'Principal').trim().toLocaleLowerCase('es');
    if(wanted==='familia')throw new CalendarError('calendar_denied');
    const source=this.sources.find(item=>item.name.toLocaleLowerCase('es')===wanted);
    if(!source?.writable)throw new CalendarError('calendar_denied');
    return source;
  }
  private async listEvents(access:string,calendarId:string,params:Record<string,string>):Promise<CalendarEvent[]> {
    const items:CalendarEvent[]=[];let pageToken:string|undefined;
    for(let pages=0;;pages++) {
      if(pages>=100)throw new CalendarError('response_limit');
      const page=pageSchema.parse(await this.api(access,`${eventsUrl(calendarId)}?${new URLSearchParams({...params,...(pageToken?{pageToken}:{})})}`));
      items.push(...page.items);pageToken=page.nextPageToken;if(!pageToken)return items;
    }
  }
  /** Reads every source; a failing one is reported by name and the others still answer. All failing: the first error. */
  private async readAll(client:Queryable,owner:string,access:string,params:Record<string,string>):Promise<{events:Array<{event:CalendarEvent;source:Source}>;failed:string[]}> {
    const results=await Promise.all(this.sources.map(async source=>{
      try {return {source,items:await this.listEvents(access,source.id,params)};}
      catch(error) {return {source,error};}
    }));
    const ok=results.filter(r=>'items' in r) as Array<{source:Source;items:CalendarEvent[]}>;
    if(!ok.length)throw (results[0] as {error:unknown}).error;
    // Writable sources are cached for edits, priority and agent reminders. Read-only Familia never enters the write cache.
    for(const r of ok)if(r.source.writable)for(const event of r.items)await this.cache(client,owner,event,r.source);
    return {events:ok.flatMap(r=>r.items.map(event=>({event,source:r.source}))),failed:results.filter(r=>'error' in r).map(r=>r.source.name)};
  }
  private unreadable(failed:string[]):string {
    return failed.length?`⚠️ No pude leer el calendario ${failed.map(n=>`«${n}»`).join(' ni el ')}; muestro los demás.`:'';
  }
  private async api(access:string,url:string,method='GET',body?:unknown,etag?:string):Promise<unknown> {
    return this.oauth.http.request(url,{method,headers:{authorization:`Bearer ${access}`,...(body?{'content-type':'application/json'}:{}),...(etag?{'if-match':etag}:{})},...(body?{body:JSON.stringify(body)}:{})},method==='GET');
  }
  private async cache(client:Queryable,owner:string,event:CalendarEvent,source:Pick<Source,'name'|'primary'>={name:'Principal',primary:true},fields:Record<string,string>={}) {
    await client.query(`INSERT INTO nexo.calendar_events(owner_id,event_id,event,priority,agent_reminders,calendar_name) VALUES($1,$2,$3,$4,$5,$7)
      ON CONFLICT(owner_id,event_id) DO UPDATE SET event=excluded.event,
      calendar_name=excluded.calendar_name,
      priority=COALESCE(excluded.priority,nexo.calendar_events.priority),
      agent_reminders=CASE WHEN $6 THEN excluded.agent_reminders ELSE nexo.calendar_events.agent_reminders END`,
    [owner,event.id,JSON.stringify(event),fields.priority??null,JSON.stringify(fields.agentReminders!==undefined?minutes(fields.agentReminders):[]),fields.agentReminders!==undefined,source.primary?null:source.name]);
  }
  async prepare(client:Queryable,ctx:AssistantContext,draft:ActionDraft):Promise<ActionDraft> {
    if(!draft.type.startsWith('calendar.'))return draft;
    validateCalendarDraft(draft);let fields={...draft.fields};
    if(draft.type==='calendar.delete_many')return this.prepareMany(client,ctx,draft);
    if(draft.type==='calendar.create') {
      fields=categorize(fields);const source=this.writable(fields.calendar);fields.calendar=source.name;
      if(fields.repeatDays!==undefined||fields.repeatUntil!==undefined)fields._repeatCount=String(recurrenceCount(fields));
    }
    const connection=await this.oauth.connection(client,ctx.userId);
    // Preserve original baseline through corrections. Never silently rebase a stale preview.
    if(fields._generation&&fields._generation!==connection.generation)throw new CalendarError('conflict');
    fields._generation=connection.generation;
    if(draft.type!=='calendar.create'&&fields.eventId) {
      const eventId=fields.eventId;
      const cached=(await client.query('SELECT calendar_name FROM nexo.calendar_events WHERE owner_id=$1 AND event_id=$2',[ctx.userId,eventId])).rows[0];
      const source=this.writable(fields.calendar??(cached?.calendar_name?String(cached.calendar_name):'Principal'));
      fields.calendar=source.name;
      if(fields.color!==undefined)fields={...fields,color:categorize({...fields,kind:fields.kind??'otro'}).color!};
      const event=eventSchema.parse(await this.api(connection.access,eventUrl(source.id,eventId)));
      if(event.status==='cancelled')throw new CalendarError('missing');
      if(event.recurringEventId)throw new CalendarError('series_edit');
      if(event.recurrence) {
        if(draft.type==='calendar.update')throw new CalendarError('series_edit');
        if(!event.extendedProperties?.private?.nexoOperation)throw new CalendarError('series_foreign');
        fields._series='true';fields._seriesCount=String(this.seriesCount(event,fields.timezone??'UTC'));
      }
      if(!event.etag)throw new CalendarError('unavailable');
      if(fields._etag&&fields._etag!==event.etag)throw new CalendarError('conflict');
      fields._etag=event.etag;
      const timezone=fields.timezone??String((await client.query('SELECT timezone FROM nexo.assistant_settings WHERE owner_id=$1',[ctx.userId])).rows[0]?.timezone??'UTC');
      fields._summary=this.describe(event,timezone);
      if(draft.type==='calendar.update') {
        if(fields.allDay===undefined)fields.allDay=event.start?.date?'true':'false';
        if(fields.allDay!==(event.start?.date?'true':'false')&&(!fields.start||!fields.end))throw new CalendarError('invalid');
        const start=fields.start??event.start?.dateTime??event.start?.date;
        const end=fields.end??event.end?.dateTime??event.end?.date;
        if(start&&end&&Date.parse(end)<=Date.parse(start))throw new CalendarError('invalid');
      }
      await this.cache(client,ctx.userId,event,source);
    }
    return {...draft,fields};
  }
  async execute(ctx:AssistantContext,draft:ActionDraft,key:string):Promise<{text:string}> {
    if(!draft.type.startsWith('calendar.'))throw new Error('action_provider_unavailable');
    return asUser(this.oauth.db,ctx.userId,async client=>{
      // Additional boundary: this adapter cannot bypass the engine's durable confirmation.
      const claim=(await client.query(`SELECT id FROM nexo.assistant_operations WHERE owner_id=$1 AND conversation_id=$2
        AND idempotency_key=$3 AND status='executing' AND draft=$4::jsonb FOR UPDATE`,[ctx.userId,ctx.conversationId,key,JSON.stringify(draft)])).rows[0];
      if(!claim)throw new CalendarError('permission');
      validateCalendarDraft(draft,true);
      const connection=await this.oauth.connection(client,ctx.userId);const f=draft.fields;
      if(!f._generation||f._generation!==connection.generation)throw new CalendarError('conflict');
      if(draft.type==='calendar.create') {
        const source=this.writable(f.calendar);
        const event=await this.createOne(connection.access,source,draft,ctx.userId,key);
        await this.cache(client,ctx.userId,event,source,f);
        const created=`Creé el evento ${event.summary??f.title} en ${source.name} para el ${when(event,f.timezone??'UTC')}.`;
        return {text:`${created}${link(event)}${this.reminderNote(f)}`,stored:`${created}${link(event)}${this.reminderNote(f)}${ref(event.id)}`};
      }
      if(draft.type==='calendar.delete_many')return this.deleteMany(client,ctx.userId,connection.access,f);
      if(draft.type==='calendar.create_many')return this.createMany(client,ctx.userId,connection.access,f,key);
      if(!f.eventId||!f._etag)throw new CalendarError('invalid');
      const source=this.writable(f.calendar);
      if(draft.type==='calendar.delete') {
        const current=eventSchema.parse(await this.api(connection.access,eventUrl(source.id,f.eventId)));
        if(current.recurringEventId)throw new CalendarError('series_edit');
        if(current.recurrence&&!current.extendedProperties?.private?.nexoOperation)throw new CalendarError('series_foreign');
        if(Boolean(current.recurrence)!==(f._series==='true'))throw new CalendarError('conflict');
        await this.api(connection.access,`${eventUrl(source.id,f.eventId)}?sendUpdates=none`,'DELETE',undefined,f._etag);
        await this.cache(client,ctx.userId,{id:f.eventId,status:'cancelled'},source);
        const scope=f._series==='true'?'toda la serie':'el evento';
        return {text:`Eliminé ${scope} de ${source.name}${f._summary?`: ${f._summary.split(' | ')[0]}`:''}.`,stored:`Eliminé ${scope} de ${source.name}${f._summary?`: ${f._summary.split(' | ')[0]}`:''}.${ref(f.eventId)}`};
      }
      const current=eventSchema.parse(await this.api(connection.access,eventUrl(source.id,f.eventId)));
      if(current.recurrence||current.recurringEventId)throw new CalendarError('series_edit');
      const body=eventBody(draft);
      const event=eventSchema.parse(Object.keys(body).length?await this.api(connection.access,`${eventUrl(source.id,f.eventId)}?sendUpdates=none`,'PATCH',body,f._etag):current);
      if(!Object.keys(body).length&&event.etag!==f._etag)throw new CalendarError('conflict');
      await this.cache(client,ctx.userId,event,source,f);
      const updated=`Actualicé el evento ${event.summary??'de Google Calendar'}: queda para el ${when(event,f.timezone??'UTC')}.`;
      return {text:`${updated}${link(event)}${this.reminderNote(f)}`,stored:`${updated}${link(event)}${this.reminderNote(f)}${ref(event.id)}`};
    });
  }
  /**
   * One new event with an ID derived from the confirmed operation: a repeated «sí» or a retry finds it (409) instead of
   * creating a copy. A 409 that is not ours is a conflict.
   */
  private async createOne(access:string,source:Source,draft:ActionDraft,owner:string,key:string):Promise<CalendarEvent> {
    const id=generatedId(owner,key),marker=generatedId(owner,`operation:${key}`);
    try {return eventSchema.parse(await this.api(access,`${eventsUrl(source.id)}?sendUpdates=none`,'POST',{...eventBody(draft),id,extendedProperties:{private:{nexoOperation:marker}}}));}
    catch(error) {
      if(!(error instanceof CalendarError&&error.status===409))throw error;
      const event=eventSchema.parse(await this.api(access,eventUrl(source.id,id)));
      if(event.extendedProperties?.private?.nexoOperation!==marker||event.status==='cancelled')throw new CalendarError('conflict');
      return event;
    }
  }
  /** After a failed POST with no clear answer (5xx, timeout): read the event by its own ID. Found and ours: created. 404: not created. */
  private async verifyCreated(access:string,source:Source,owner:string,key:string):Promise<CalendarEvent|'absent'|'unknown'> {
    try {
      const event=eventSchema.parse(await this.api(access,eventUrl(source.id,generatedId(owner,key))));
      return event.extendedProperties?.private?.nexoOperation===generatedId(owner,`operation:${key}`)&&event.status!=='cancelled'?event:'unknown';
    } catch(error) {return error instanceof CalendarError&&(error.code==='missing'||error.code==='gone')?'absent':'unknown';}
  }
  /**
   * «Agendá estos N eventos» (T-051): creates the confirmed list in order, each with its own deterministic ID (operation key
   * + index). Reports what was created, what was not and what could not be confirmed; never claims an unverified event.
   * Stops after 3 failures in a row, or at once on reconnect/permission/rate limit: the rest is reported as not created.
   */
  private async createMany(client:Queryable,owner:string,access:string,f:Record<string,string>,key:string):Promise<{text:string;stored:string}> {
    const items=createItems(f._items);
    const targets=items.map(fields=>({fields:{...fields,timezone:fields.timezone??f.timezone??'UTC'},source:this.writable(fields.calendar)}));  // a denied calendar aborts before any write
    const created:Array<{event:CalendarEvent;line:string;source:Source;fields:Record<string,string>}>=[],failed:string[]=[],uncertain:string[]=[];
    let down=0,stop=false;
    const trouble=(error:unknown)=>{if(error instanceof CalendarError&&['reconnect','permission','rate_limit'].includes(error.code))stop=true;else if(++down>=3)stop=true;};
    const label=(fields:Record<string,string>)=>`${fields.title??'Sin título'}`.replace(/[\r\n]/g,' ').slice(0,120);
    for(const [i,target] of targets.entries()) {
      const itemKey=`${key}:${i}`,draft:ActionDraft={type:'calendar.create',fields:target.fields};
      if(stop){failed.push(label(target.fields));continue;}
      try {
        const event=await this.createOne(access,target.source,draft,owner,itemKey);
        created.push({event,line:`${event.summary??label(target.fields)} · ${when(event,target.fields.timezone!)} · ${target.source.name}`,source:target.source,fields:target.fields});down=0;
      } catch(error) {
        const unclear=!(error instanceof CalendarError)||error.status===0||error.status>=500||error.code==='unavailable'||error.code==='response_limit';
        if(unclear) {
          const check=await this.verifyCreated(access,target.source,owner,itemKey);
          if(typeof check==='object'){created.push({event:check,line:`${check.summary??label(target.fields)} · ${when(check,target.fields.timezone!)} · ${target.source.name}`,source:target.source,fields:target.fields});down=0;continue;}
          (check==='absent'?failed:uncertain).push(label(target.fields));
        } else failed.push(label(target.fields));
        trouble(error);
      }
    }
    // Local copy last and apart: a database error never changes what is reported about Google. The hourly sync repairs it.
    try {
      await client.query('SAVEPOINT nexo_create_many');
      for(const item of created)await this.cache(client,owner,item.event,item.source,item.fields);
      await client.query('RELEASE SAVEPOINT nexo_create_many');
    } catch {await client.query('ROLLBACK TO SAVEPOINT nexo_create_many');}
    const n=created.length,total=items.length;
    const head=n===total?`Creé los ${n} eventos:`:n?`Creé ${n} de ${total} eventos:`:`No creé ningún evento de los ${total}.`;
    const parts=[head,...created.map(c=>`- ${c.line}`)];
    if(failed.length)parts.push('No creé:',...failed.map(t=>`- ${t}`));
    if(uncertain.length)parts.push('No puedo confirmar si se crearon (revisalos en tu agenda antes de pedirlos de nuevo):',...uncertain.map(t=>`- ${t}`));
    const notes=[...new Set(created.map(c=>this.reminderNote(c.fields)).filter(Boolean))];
    const text=`${parts.join('\n')}${notes.join('')}`;
    const stored=`${[head,...created.map(c=>`- ${c.line}${ref(c.event.id)}`),...parts.slice(created.length+1)].join('\n')}${notes.join('')}`;
    return {text,stored:stored.length<=4000?stored:text};
  }
  /**
   * «Borrá todos los eventos de X hasta el día D»: finds the events, shows nothing yet. The list (with the event IDs and
   * etags, never shown) rides on the draft; only those exact IDs can be deleted after the user's «sí».
   * Whole-title match in Principal and the writable calendars (never Familia), occurrences inside the range only.
   */
  private async prepareMany(client:Queryable,ctx:AssistantContext,draft:ActionDraft):Promise<ActionDraft> {
    const fields={...draft.fields};for(const key of ['_events','_list','_count','_recurring'])delete fields[key];
    const title=fields.title?.trim();
    if(!title||!fields.end)return {...draft,fields};  // the engine asks for what is missing
    const timezone=fields.timezone??'UTC',endDay=fields.end.slice(0,10),startDay=fields.start?.slice(0,10);
    fields.end=endDay;if(startDay)fields.start=startDay;else delete fields.start;
    if(startDay&&endDay<startDay)throw new CalendarError('invalid_date');
    const connection=await this.oauth.connection(client,ctx.userId);
    fields._generation=connection.generation;
    const from=startDay?zonedInstant(startDay,'00:00',timezone):this.now(),to=zonedInstant(nextDay(endDay),'00:00',timezone);
    if(to.getTime()<=from.getTime())throw new CalendarError('no_matches');
    if(to.getTime()-from.getTime()>CalendarService.maxRangeDays*86400000)throw new CalendarError('range_too_long');
    const found:Array<{event:CalendarEvent;source:Source;at:number}>=[],seen=new Set<string>();
    for(const source of this.sources.filter(item=>item.writable)) {
      // A source that cannot be read in full aborts the proposal: never a list that silently misses a calendar.
      const items=await this.listEvents(connection.access,source.id,{timeMin:from.toISOString(),timeMax:to.toISOString(),timeZone:timezone,singleEvents:'true',orderBy:'startTime',maxResults:'250'});
      for(const event of items) {
        const key=`${source.id}\n${event.id}`;
        // Series masters (recurrence) never come with singleEvents, and are never deleted here: occurrences only.
        if(seen.has(key)||event.status==='cancelled'||event.recurrence||!titleMatches(event.summary??'',title))continue;
        const at=event.start?.date?zonedInstant(event.start.date,'00:00',timezone).getTime():Date.parse(event.start?.dateTime??'');
        // «Desde ahora» does not touch what already started; every event must start inside the asked range.
        if(!Number.isFinite(at)||at<from.getTime()||at>=to.getTime())continue;
        if(!event.etag)throw new CalendarError('unavailable');
        seen.add(key);found.push({event,source,at});
      }
    }
    if(!found.length)throw new CalendarError('no_matches');
    if(found.length>BULK_MAX_EVENTS)throw new CalendarError('too_many');
    found.sort((a,b)=>a.at-b.at);
    const lines=found.map(({event,source})=>`- ${when(event,timezone).replace(/^./,c=>c.toUpperCase())} · ${(event.summary??'Sin título').replace(/[\r\n]/g,' ').slice(0,120)} · ${source.name}`);
    const list=lines.join('\n');
    if(list.length>BULK_MAX_LIST_CHARS)throw new CalendarError('too_many');
    fields._list=list;fields._count=String(found.length);
    fields._events=JSON.stringify(found.map(({event,source},i)=>({i:event.id,c:source.name,e:event.etag!,d:lines[i]!.slice(2,300),...(event.recurringEventId?{s:event.recurringEventId,h:fingerprint(event)}:{})})));
    if(found.some(({event})=>event.recurringEventId))fields._recurring='true';
    return {...draft,fields};
  }
  /**
   * Deletes exactly the confirmed occurrences, one by one: re-reads each (changed etag or master: skipped), deletes with
   * If-Match, 404/410 = already gone. Always answers with what is verified; IDs never leave this method.
   */
  private async deleteMany(client:Queryable,owner:string,access:string,f:Record<string,string>):Promise<{text:string;stored:string}> {
    const selection:BulkSelection=parseSelection(f._events);
    const targets=selection.map(item=>({...item,source:this.writable(item.c)}));  // an unknown or denied calendar aborts before any delete
    const gone:string[]=[],deleted:string[]=[],changed:string[]=[],failed:string[]=[],uncertain:string[]=[];
    // Google down: after three errors in a row the rest is not attempted (each try may take 10 s with the conversation busy).
    const removed:typeof targets=[];let stop=false,down=0;
    // Deleting one occurrence changes the etag of the others in its series (live 2026-12-03: 1 of 8). Only for series already
    // touched by this same run, an etag change is accepted when what the user saw is identical; the delete uses the fresh etag.
    const touched=new Set<string>();
    const trouble=(error:unknown)=>{if(error instanceof CalendarError&&['reconnect','permission','rate_limit'].includes(error.code))stop=true;else if(++down>=3)stop=true;};
    for(const target of targets) {
      if(stop){failed.push(target.d);continue;}
      const url=eventUrl(target.source.id,target.i);
      const sibling=target.s!==undefined&&target.h!==undefined&&touched.has(`${target.source.id}\n${target.s}`);
      const same=(event:CalendarEvent)=>!event.recurrence&&!!event.etag&&(event.etag===target.e||(sibling&&event.recurringEventId===target.s&&fingerprint(event)===target.h));
      let etag:string;
      const absent=(error:unknown)=>error instanceof CalendarError&&(error.status===404||error.status===410);
      try {
        let current:CalendarEvent;
        try {current=eventSchema.parse(await this.api(access,url));}
        catch(error) {if(absent(error)){down=0;gone.push(target.d);removed.push(target);continue;}throw error;}
        if(current.status==='cancelled'){down=0;gone.push(target.d);removed.push(target);continue;}
        if(!same(current)){down=0;changed.push(target.d);continue;}
        etag=current.etag!;
      } catch(error) {
        // The read failed before any delete: certainly not deleted.
        failed.push(target.d);trouble(error);
        continue;
      }
      try {
        for(let attempt=0;;attempt++) {
          try {await this.api(access,`${url}?sendUpdates=none`,'DELETE',undefined,etag);break;}
          catch(error) {
            // 412 = certainly not deleted. Google may still be spreading the sibling's new etag: look again, same checks.
            if(!sibling||attempt>=2||!(error instanceof CalendarError)||error.status!==412)throw error;
            let again:CalendarEvent;
            try {again=eventSchema.parse(await this.api(access,url));}
            catch(read) {if(absent(read))throw read;throw error;}
            if(again.status==='cancelled')throw new CalendarError('gone',410);
            if(!same(again))throw error;
            etag=again.etag!;
          }
        }
        down=0;deleted.push(target.d);removed.push(target);
        if(target.s)touched.add(`${target.source.id}\n${target.s}`);
      } catch(error) {
        if(absent(error)){down=0;gone.push(target.d);removed.push(target);}
        else if(error instanceof CalendarError&&error.status===412){down=0;changed.push(target.d);}
        // A timeout, a network error or a 5xx on DELETE may or may not have deleted: never claimed either way.
        else if(!(error instanceof CalendarError)||error.status===0||error.status>=500||error.code==='unavailable'||error.code==='response_limit'){uncertain.push(target.d);trouble(error);}
        else {failed.push(target.d);trouble(error);}
      }
    }
    // Local copy last and apart: a database error never changes what is reported about Google. The hourly sync repairs it.
    if(removed.length) {
      await client.query('SAVEPOINT bulk_cache');
      try {
        for(const target of removed)await this.cache(client,owner,{id:target.i,status:'cancelled'},target.source);
        await client.query('RELEASE SAVEPOINT bulk_cache');
      } catch {await client.query('ROLLBACK TO SAVEPOINT bulk_cache');}
    }
    const show=(items:string[])=>items.slice(0,8).map(d=>`- ${d}`).join('\n')+(items.length>8?`\n…y ${items.length-8} más.`:'');
    const total=targets.length,done=deleted.length+gone.length,plural=(n:number)=>`${n} evento${n===1?'':'s'}`;
    const parts=[done===total?`Eliminé ${plural(deleted.length)}${gone.length?` (${gone.length} ya no estaba${gone.length===1?'':'n'})`:''}.`
      :`Eliminé ${deleted.length} de ${total}${gone.length?` (y ${gone.length} ya no estaba${gone.length===1?'':'n'})`:''}.`];
    if(changed.length)parts.push(`No toqué ${changed.length===1?'este, que cambió':'estos, que cambiaron'} desde la vista previa:\n${show(changed)}`);
    if(failed.length)parts.push(`No borré:\n${show(failed)}`);
    if(uncertain.length)parts.push(`No puedo confirmar si se borraron; revisá tu agenda antes de pedirlo de nuevo:\n${show(uncertain)}`);
    const text=parts.join('\n').slice(0,3900);
    return {text,stored:text};
  }
  private reminderNote(f:Record<string,string>):string {
    return `${f.reminders!==undefined?'\nAlarmas de Google (minutos antes): '+(f.reminders||'ninguna')+'.':''}${f.agentReminders!==undefined?'\nAvisos del agente por WhatsApp: '+humanBefore(minutes(f.agentReminders))+'. Llegan dentro de las 24 horas desde tu último mensaje; si no, cuando vuelvas a escribir.':''}`;
  }
  private describe(event:CalendarEvent,timezone:string):string {
    const fmt=(point:CalendarEvent['start'])=>point?.date?`${point.date} (día completo; fin exclusivo)`:point?.dateTime?new Intl.DateTimeFormat('es-AR',{timeZone:timezone,dateStyle:'short',timeStyle:'short'}).format(new Date(point.dateTime)):'sin fecha';
    return `${(event.summary??'Sin título').replace(/[\r\n]/g,' ').slice(0,500)} | ${fmt(event.start)} → ${fmt(event.end)} (${timezone})`;
  }
  private seriesCount(event:CalendarEvent,timezone:string):number {
    const rule=event.recurrence?.find(value=>value.startsWith('RRULE:')),byDay=/BYDAY=([A-Z,]+)/.exec(rule??'')?.[1],until=/UNTIL=(\d{8}T\d{6}Z)/.exec(rule??'')?.[1];
    if(!event.start?.dateTime||!byDay||!until)return 0;
    const codes:Record<string,string>={MO:'lu',TU:'ma',WE:'mi',TH:'ju',FR:'vi',SA:'sa',SU:'do'};
    const repeatDays=byDay.split(',').map(code=>codes[code]).filter(Boolean).join(','),repeatUntil=localDay(new Date(until.replace(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/,'$1-$2-$3T$4:$5:$6Z')),timezone);
    try {return recurrenceCount({start:event.start.dateTime,end:event.end?.dateTime??event.start.dateTime,timezone,kind:'cursada',repeatDays,repeatUntil});}catch{return 0;}
  }
  /** Longest query range (pagination covers any number of events). Decision 2026-11-23: 92 days, about 3 months. */
  static readonly maxRangeDays=92;
  private range(fields:Record<string,string>):{start:string;end:string;timezone:string;tooLong:boolean} {
    const {start,end,timezone='UTC'}=fields;
    try {new Intl.DateTimeFormat('es',{timeZone:timezone}).format();}catch{throw new CalendarError('invalid_zone');}
    if(!start||!end||!validCalendarInstant(start)||!validCalendarInstant(end)||Date.parse(end)<=Date.parse(start))throw new CalendarError('invalid_date');
    return {start,end,timezone,tooLong:Date.parse(end)-Date.parse(start)>CalendarService.maxRangeDays*86400000};
  }
  async query(client:Queryable,ctx:AssistantContext,query:CalendarQuery):Promise<string|{text:string;stored:string}> {
    try {return await this.readQuery(client,ctx,query);}catch(error){return calendarMessage(error);}
  }
  async queryResult(client:Queryable,ctx:AssistantContext,query:CalendarQuery):Promise<CalendarReadResult> {
    try {
      const out=await this.readQuery(client,ctx,query);
      return {status:'ok',text:typeof out==='string'?out:out.text,stored:typeof out==='string'?out:out.stored};
    } catch(error) {
      const code=error instanceof CalendarError?error.code:'unavailable';
      return {status:code==='not_connected'?'not_connected':'unavailable',code,text:calendarMessage(error)};
    }
  }
  private async readQuery(client:Queryable,ctx:AssistantContext,query:CalendarQuery):Promise<string|{text:string;stored:string}> {
      const connection=await this.oauth.connection(client,ctx.userId);
      if(query.type==='calendar.sync')return await this.sync(client,ctx,connection);
      if(query.type==='calendar.get') {
        if(!query.fields.eventId)throw new CalendarError('invalid');
        const cached=(await client.query('SELECT calendar_name FROM nexo.calendar_events WHERE owner_id=$1 AND event_id=$2',[ctx.userId,query.fields.eventId])).rows[0];
        const source=this.writable(cached?.calendar_name?String(cached.calendar_name):'Principal');
        const event=eventSchema.parse(await this.api(connection.access,eventUrl(source.id,query.fields.eventId)));
        if(event.status==='cancelled')throw new CalendarError('missing');
        await this.cache(client,ctx.userId,event,source);
        // The id stays only in the stored history (for follow-up edits), never in the text the user reads.
        const text=this.describe(event,query.fields.timezone??'UTC')+link(event)+await this.metadata(client,ctx.userId,event.id);
        return {text,stored:text+ref(event.id)};
      }
      const {start,end,timezone,tooLong}=this.range(query.fields);
      if(tooLong) {
        // Not an error: say the limit and offer the longest range that fits.
        const [,mm,dd]=localDay(new Date(Date.parse(start)+CalendarService.maxRangeDays*86400000-1),timezone).split('-'),last=dd+'/'+mm;
        return `Puedo buscar hasta 3 meses por vez. ¿Te muestro hasta el ${last}?`;
      }
      const {events,failed}=await this.readAll(client,ctx.userId,connection.access,{timeMin:start,timeMax:end,timeZone:timezone,singleEvents:'true',orderBy:'startTime',maxResults:'250'});
      const warning=this.unreadable(failed);
      // Date-only events start at local midnight in the user's IANA zone (DST-aware), not at midnight UTC.
      const localMidnight=(day:string)=>{try {return zonedInstant(day,'00:00',timezone).getTime();}catch{throw new CalendarError('invalid');}};
      const startOf=(e:CalendarEvent)=>e.start?.date?localMidnight(e.start.date):Date.parse(e.start?.dateTime??'');
      // «finales», «parciales», «exámenes»: only events whose title has one of those words (set by the engine from the user's text).
      // Whole words only: «Final de Análisis» and «Parciales» match, «Finalizar informe» and «Parcialmente» do not.
      const words=query.type==='calendar.list'?(query.fields._titleWords??'').split(',').filter(w=>['final','parcial','examen'].includes(w)):[];
      const titled=(summary:string)=>{const t=summary.normalize('NFD').replace(/\p{M}/gu,'').toLowerCase();return words.some(w=>new RegExp(`(^|[^\\p{L}\\p{N}])${w}(es)?($|[^\\p{L}\\p{N}])`,'u').test(t));};
      const active=events.filter(({event})=>event.status!=='cancelled'&&(!words.length||titled(event.summary??'')))
        .map((x,i)=>({...x,at:startOf(x.event),i})).sort((a,b)=>(a.at-b.at)||(a.i-b.i));
      const lead=warning?`${warning}\n`:'';
      if(query.type==='calendar.list') {
        if(!active.length) {
          if(!words.length)return `${lead}No hay eventos en ese intervalo.`;
          const day=(at:number)=>{const [,m,d]=localDay(new Date(at),timezone).split('-');return `${Number(d)}/${Number(m)}`;};
          return `${lead}En Calendar no hay eventos con ${words.map(w=>`"${w}"`).join(' o ')} entre el ${day(Date.parse(start))} y el ${day(Date.parse(end)-1)}.`;
        }
        // Readable list for the user. Primary events keep their reference in the stored history so follow-up edits work;
        // events of the extra calendars have none, because Nexo writes only to the primary calendar.
        const labelled=this.extra.length>0,shown=active.slice(0,30),lines:string[]=[],stored:string[]=[];
        for(const {event,source} of shown) {
          const line=`- ${when(event,timezone).replace(/^./,c=>c.toUpperCase())} · ${(event.summary??'Sin título').replace(/[\r\n]/g,' ').slice(0,200)}${labelled?` · ${source.name}`:''}${source.writable?await this.metadata(client,ctx.userId,event.id):''}`;
          lines.push(line);stored.push(source.writable?`${line}${ref(event.id)}`:line);
        }
        // Drop whole lines (never cut the warning or the «…y N más» note) until both texts fit in 3900 characters.
        const note=(n:number)=>n?`\n…y ${n} evento${n===1?'':'s'} más. Pedime un rango más corto para verlos.`:'';
        while(lines.length>1&&(lead+stored.join('\n')+note(active.length-lines.length)).length>3900) {lines.pop();stored.pop();}
        const more=note(active.length-lines.length);
        return {text:lead+lines.join('\n')+more,stored:(lead+stored.join('\n')+more).slice(0,3900)};
      }
      // Free time from expanded events of every source; avoids an additional freebusy scope. Busy rule per calendar:
      // Google's Busy/Free mark, except calendars marked «timed» (Facultad): timed events always busy, all-day never.
      const blocks=({event,source}:{event:CalendarEvent;source:Source})=>source.timedAlwaysBusy?!!event.start?.dateTime:event.transparency!=='transparent';
      const busy=active.filter(blocks).map(({event:e})=>{
        if(!e.start||!e.end)throw new CalendarError('unavailable');
        return [e.start.date?localMidnight(e.start.date):Date.parse(e.start.dateTime??''),e.end.date?localMidnight(e.end.date):Date.parse(e.end.dateTime??'')];
      }).sort((a,b)=>a[0]!-b[0]!);
      const free:Array<[number,number]>=[];let cursor=Date.parse(start);const limit=Date.parse(end);
      for(const [s,e] of busy) {if(!Number.isFinite(s)||!Number.isFinite(e))throw new CalendarError('unavailable');if(s!>cursor)free.push([cursor,Math.min(s!,limit)]);cursor=Math.max(cursor,e!);if(cursor>=limit)break;}
      if(cursor<limit)free.push([cursor,limit]);
      const fmt=new Intl.DateTimeFormat('es-AR',{timeZone:timezone,dateStyle:'short',timeStyle:'short'});
      const partial=failed.length?`⚠️ No pude leer el calendario ${failed.map(n=>`«${n}»`).join(' ni el ')}: puede haber ocupaciones que no veo.\n`:'';
      if(free.length>20)return `${partial}Hay muchos intervalos libres. Pedí un intervalo más corto.`;
      const header=this.extra.length?`Disponibilidad según ${this.sources.filter(s=>!failed.includes(s.name)).map(s=>s.name).join(', ')}:`:`Disponibilidad del calendario principal (${timezone}):`;  // without extra calendars: exactly as before
      return partial+(free.length?`${header}\n`+free.map(([s,e])=>`${fmt.format(s)} → ${fmt.format(e)}`).join('\n'):'No hay disponibilidad en ese intervalo.');
  }
  /**
   * Deterministic lookup for «borrá/mové el evento X» when the model has no eventId (the reference left the recent
   * history): active events between start and end whose title contains the requested one, ignoring case and accents.
   */
  async find(client:Queryable,ctx:AssistantContext,title:string,start:string,end:string,timezone:string):Promise<Array<{eventId:string;title:string;when:string}>> {
    const plain=(v:string)=>v.normalize('NFD').replace(/\p{M}/gu,'').toLowerCase().replace(/\s+/g,' ').trim();
    const connection=await this.oauth.connection(client,ctx.userId);
    const wanted=plain(title).slice(0,200),items:Array<{event:CalendarEvent;source:Source}>=[];
    for(const source of this.sources.filter(item=>item.writable)) {
      let pageToken:string|undefined;
      for(let pages=0;pages<4;pages++) {
        const params=new URLSearchParams({timeMin:start,timeMax:end,timeZone:timezone,singleEvents:'true',orderBy:'startTime',maxResults:'250',...(pageToken?{pageToken}:{})});
        const page=pageSchema.parse(await this.api(connection.access,`${eventsUrl(source.id)}?${params}`));
        for(const event of page.items)if(event.status!=='cancelled'){items.push({event,source});await this.cache(client,ctx.userId,event,source);}
        pageToken=page.nextPageToken;if(!pageToken)break;
      }
    }
    // Both directions: «prueba de aviso» finds «Prueba de aviso del lunes», and «evento prueba de aviso» finds «Prueba de
    // aviso» (only titles of 4+ characters, so «Té» does not match every request). Decision 2026-11-22 (T-029).
    const matches=(summary:string)=>{const s=plain(summary);return !wanted||s.includes(wanted)||(s.length>=4&&wanted.includes(s));};
    return items.filter(({event})=>matches(event.summary??'')).sort((a,b)=>Date.parse(a.event.start?.dateTime??a.event.start?.date??'')-Date.parse(b.event.start?.dateTime??b.event.start?.date??'')).slice(0,20)
      .map(({event,source})=>({eventId:event.id,title:(event.summary??'Sin título').replace(/[\r\n]/g,' ').slice(0,200),when:`${when(event,timezone)} · ${source.name}`}));
  }
  private async metadata(client:Queryable,owner:string,id:string):Promise<string> {
    const row=(await client.query('SELECT priority,agent_reminders FROM nexo.calendar_events WHERE owner_id=$1 AND event_id=$2',[owner,id])).rows[0];
    return `${row?.priority?` | Prioridad: ${row.priority}`:''}${Array.isArray(row?.agent_reminders)&&row.agent_reminders.length?' | Avisos del agente: '+humanBefore(row.agent_reminders as number[]):''}`;
  }
  /** Hourly scheduler entrypoint (stage 8). Throws on failure so the run is retried; the cursor never advances on partial failure. */
  async syncFor(client:Queryable,owner:string):Promise<string> {
    const connection=await this.oauth.connection(client,owner);
    const synced=await this.sync(client,{userId:owner,identityId:'',conversationId:''},connection);
    const failed:string[]=[];
    for(const source of this.sources.filter(item=>!item.primary)) {
      try {
        if(!source.writable)await this.api(connection.access,`${eventsUrl(source.id)}?${new URLSearchParams({maxResults:'1',timeMin:new Date().toISOString(),singleEvents:'true'})}`);
        else {
          const items=await this.listEvents(connection.access,source.id,{maxResults:'250',timeMin:new Date(Date.now()-86400000).toISOString(),timeMax:new Date(Date.now()+CalendarService.maxRangeDays*86400000).toISOString(),singleEvents:'false'});
          for(const event of items)await this.cache(client,owner,event,source);
        }
      }
      catch {failed.push(source.name);}
    }
    return failed.length?`${synced} Sin acceso a: ${failed.join(', ')}.`:synced;
  }
  private async sync(client:Queryable,ctx:AssistantContext,connection:{access:string;syncToken?:string}):Promise<string> {
    let token=connection.syncToken;
    for(let reset=0;reset<2;reset++) {
      let pageToken:string|undefined;const events:CalendarEvent[]=[];
      try {
        for(let pages=0;;pages++) {
          if(pages>=100)throw new CalendarError('response_limit');
          const params=new URLSearchParams({showDeleted:'true',maxResults:'250',...(token?{syncToken:token}:{}),...(pageToken?{pageToken}:{})});
          const page=pageSchema.parse(await this.api(connection.access,`${base}?${params}`));events.push(...page.items);
          pageToken=page.nextPageToken;
          if(!pageToken) {
            if(!page.nextSyncToken)throw new CalendarError('unavailable');
            // Apply only once all pages succeed; do not advance cursor after partial failure.
            if(!token)await client.query(`UPDATE nexo.calendar_events SET event=jsonb_build_object('id',event_id,'status','cancelled') WHERE owner_id=$1 AND calendar_name IS NULL`,[ctx.userId]);
            for(const event of events)await this.cache(client,ctx.userId,event,this.sources[0]!);
            await client.query('UPDATE nexo.calendar_connections SET sync_token=$2 WHERE owner_id=$1',[ctx.userId,page.nextSyncToken]);
            return `Calendar sincronizado: ${events.length} cambios revisados.`;
          }
        }
      }catch(error) {if(reset===0&&error instanceof CalendarError&&error.status===410){token=undefined;continue;}throw error;}
    }
    throw new CalendarError('unavailable');
  }
}
