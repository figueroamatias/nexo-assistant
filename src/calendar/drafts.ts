import type { ActionDraft } from '../assistant/contracts.js';
import { CalendarError } from './http.js';
import { colorId } from './categories.js';
import { localDay,nextDay,shiftDay,zonedInstant } from '../automations/time.js';

export const calendarFields=['title','start','end','eventId','timezone','allDay','priority','reminders','agentReminders','kind','kindEvidence','calendar','color','repeatDays','repeatUntil','day'];
const repeatCodes={lu:'MO',ma:'TU',mi:'WE',ju:'TH',vi:'FR',sa:'SA',do:'SU'} as const;
const dayCodes=Object.keys(repeatCodes) as Array<keyof typeof repeatCodes>;
export function validCalendarDate(value:string):boolean {
  if(!/^\d{4}-\d{2}-\d{2}$/.test(value))return false;
  const time=Date.parse(value+'T00:00:00Z');return Number.isFinite(time)&&new Date(time).toISOString().slice(0,10)===value;
}
export function validCalendarInstant(value:string):boolean {
  const parts=/^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,3})?)?(Z|[+-](\d{2}):(\d{2}))$/.exec(value);
  return !!parts&&validCalendarDate(parts[1]!)&&Number(parts[2])<24&&Number(parts[3])<60&&Number(parts[4]??0)<60&&Number(parts[6]??0)<=14&&Number(parts[7]??0)<60&&Number.isFinite(Date.parse(value));
}
export function minutes(value:string):number[] {
  if(value==='')return [];
  const parts=value.split(',');
  if(parts.length>5||parts.some(p=>!/^\d{1,5}$/.test(p.trim())))throw new CalendarError('invalid');
  const result=parts.map(p=>Number(p.trim()));
  if(result.some(n=>n>40320)||new Set(result).size!==result.length)throw new CalendarError('invalid');
  return result;
}
export function repeatDays(value:string|undefined):Array<keyof typeof repeatCodes> {
  if(!value?.trim())return [];
  const days=value.split(',').map(v=>v.trim().toLowerCase()) as Array<keyof typeof repeatCodes>;
  if(!days.length||days.length>7||days.some(day=>!dayCodes.includes(day))||new Set(days).size!==days.length)throw new CalendarError('invalid_recurrence');
  return days;
}
const weekday=(day:string):keyof typeof repeatCodes=>dayCodes[(new Date(`${day}T12:00:00Z`).getUTCDay()+6)%7]!;
export function recurrenceRule(fields:Record<string,string>):string|undefined {
  if(fields.repeatDays===undefined&&fields.repeatUntil===undefined)return undefined;
  const days=repeatDays(fields.repeatDays),until=fields.repeatUntil,timezone=fields.timezone??'UTC';
  if(!days.length||!until||!validCalendarDate(until)||!fields.start)throw new CalendarError('invalid_recurrence');
  const startDay=fields.allDay==='true'?fields.start:localDay(new Date(fields.start),timezone);
  if(!validCalendarDate(startDay)||until<startDay||until>shiftDay(startDay,366)||!days.includes(weekday(startDay)))throw new CalendarError('invalid_recurrence');
  const endOfDay=new Date(zonedInstant(nextDay(until),'00:00',timezone).getTime()-1000);
  const compact=endOfDay.toISOString().replace(/[-:]/g,'').replace(/\.000Z$/,'Z');
  return `RRULE:FREQ=WEEKLY;BYDAY=${days.map(day=>repeatCodes[day]).join(',')};UNTIL=${compact}`;
}
export function recurrenceCount(fields:Record<string,string>):number {
  if(!recurrenceRule(fields))return 0;
  const days=new Set(repeatDays(fields.repeatDays)),timezone=fields.timezone??'UTC';
  const first=fields.allDay==='true'?fields.start!:localDay(new Date(fields.start!),timezone);let count=0;
  for(let day=first;day<=fields.repeatUntil!;day=nextDay(day))if(days.has(weekday(day)))count++;
  return count;
}
export function needsExamTime(fields:Record<string,string>):boolean {
  return ['final','parcial'].includes(fields.kind??'')&&fields.allDay!=='true'&&(!fields.start||!fields.end);
}
export const examTimeQuestion='¿A qué hora es? Si no sabés, decime “todo el día”.';
export function validateCalendarDraft(draft:ActionDraft,complete=false):void {
  const f=draft.fields;
  if(f.allDay!==undefined&&!['true','false'].includes(f.allDay))throw new CalendarError('invalid');
  if(f.timezone)try{new Intl.DateTimeFormat('es',{timeZone:f.timezone}).format();}catch{throw new CalendarError('invalid');}
  if(f.priority&&!['alta','media','baja'].includes(f.priority))throw new CalendarError('invalid');
  for(const name of ['reminders','agentReminders'])if(f[name]!==undefined)minutes(f[name]!);
  if(f.title!==undefined&&(!f.title.trim()||f.title.length>500))throw new CalendarError('invalid');
  if(f.eventId!==undefined&&(!/^[a-zA-Z0-9_@.-]{1,1024}$/.test(f.eventId)))throw new CalendarError('invalid');
  if(f.color!==undefined)colorId(f.color);
  if(f.day!==undefined&&!validCalendarDate(f.day))throw new CalendarError('invalid');
  if(f.calendar!==undefined&&(!f.calendar.trim()||f.calendar.length>40||/[\r\n]/.test(f.calendar)))throw new CalendarError('invalid_calendar');
  if(f.kind!==undefined&&!['final','parcial','cursada','entrega','trabajo','social','tramite','salud','otro'].includes(f.kind))throw new CalendarError('invalid');
  if(draft.type==='calendar.create_many') {
    // Only internal fields: the events ride in _items, each one validated exactly like a single calendar.create.
    if(Object.keys(f).some(k=>!['timezone','_generation','_items','_rest'].includes(k)))throw new CalendarError('invalid');
    const items=createItems(f._items);
    for(const item of items)validateCalendarDraft({type:'calendar.create',fields:item},complete);
    if(complete&&!f._generation)throw new CalendarError('invalid');return;
  }
  if(draft.type==='calendar.delete_many') {
    // Local days (end inclusive); an instant from the model is cut to its day by the service. Never an event ID.
    if(Object.keys(f).some(k=>!['title','start','end','timezone','_generation','_events','_list','_count','_recurring'].includes(k)))throw new CalendarError('invalid');
    for(const name of ['start','end'])if(f[name]!==undefined&&!validCalendarDate(f[name]!.slice(0,10)))throw new CalendarError('invalid_date');
    if(complete&&(!f.title?.trim()||!f.end||!f._events||!f._generation))throw new CalendarError('invalid');return;
  }
  if(draft.type==='calendar.delete') {
    if(Object.keys(f).some(k=>!['eventId','calendar','_etag','_generation','_summary','_series','_seriesCount'].includes(k)))throw new CalendarError('invalid');
    if(complete&&!f.eventId)throw new CalendarError('invalid');return;
  }
  for(const name of ['start','end'])if(f[name]!==undefined&&!(f.allDay==='true'?validCalendarDate(f[name]!):validCalendarInstant(f[name]!)))throw new CalendarError('invalid');
  if(f.start&&f.end&&Date.parse(f.end)<=Date.parse(f.start))throw new CalendarError('invalid');
  if(f.repeatDays!==undefined||f.repeatUntil!==undefined) {
    if(draft.type!=='calendar.create'||f.kind!=='cursada'||f.agentReminders?.trim())throw new CalendarError('invalid_recurrence');
    if(f.start)recurrenceRule(f);
  }
  if(draft.type==='calendar.create'&&complete&&(!f.title||!f.start||!f.end))throw new CalendarError('invalid');
  if(draft.type==='calendar.update'&&complete&&(!f.eventId||!Object.keys(f).some(k=>['title','start','end','priority','reminders','agentReminders','kind','calendar','color'].includes(k))))throw new CalendarError('invalid');
}
/** Most events one «crear varios» proposal may hold (T-051). */
export const CREATE_MAX_EVENTS=15;
/** The events of a calendar.create_many proposal: 2-15 field sets of string values. */
export function createItems(value:string|undefined):Array<Record<string,string>> {
  let parsed:unknown;
  try {parsed=JSON.parse(value??'');} catch {throw new CalendarError('invalid');}
  if(!Array.isArray(parsed)||parsed.length<2||parsed.length>CREATE_MAX_EVENTS)throw new CalendarError('invalid');
  return parsed.map(item=>{
    if(!item||typeof item!=='object'||Array.isArray(item)||Object.entries(item).some(([k,v])=>typeof v!=='string'||k==='eventId'))throw new CalendarError('invalid');
    return item as Record<string,string>;
  });
}
export function eventBody(draft:ActionDraft):Record<string,unknown> {
  validateCalendarDraft(draft,true);const f=draft.fields;const body:Record<string,unknown>={};
  if(f.title!==undefined)body.summary=f.title;
  for(const name of ['start','end'])if(f[name])body[name]=f.allDay==='true'?{date:f[name]}:{dateTime:f[name],...(f.timezone?{timeZone:f.timezone}:{})};
  if(f._note)body.description=`Itinerario: ${f._note.slice(0,300)}`;
  if(f.reminders!==undefined)body.reminders={useDefault:false,overrides:minutes(f.reminders).map(minutes=>({method:'popup',minutes}))};
  const eventColor=colorId(f.color);if(eventColor)body.colorId=eventColor;
  const recurrence=recurrenceRule(f);if(recurrence)body.recurrence=[recurrence];
  return body;
}
