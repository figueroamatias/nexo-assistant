import { NotesError } from './github.js';
import { zonedInstant } from '../automations/time.js';

/**
 * City itineraries (T-055). The model only structures what the user wrote (city, days, items); everything in the note
 * (frontmatter, headings, bullets) is produced here with a fixed format. User text is data: it is written literally,
 * collapsed to one line, and never interpreted.
 */
export interface ItineraryItem {hora?:string;fin?:string;texto:string}
export interface ItineraryDay {fecha:string;titulo?:string;items:ItineraryItem[]}
export type RawItineraryDay={fecha:string;titulo?:string;items:Array<{hora?:string;fin?:string;texto:string}>};
export const maxItineraryDays=20,maxItineraryItems=20,maxItemChars=200,maxTitleChars=80;

const weekdays=['Domingo','Lunes','Martes','Miércoles','Jueves','Viernes','Sábado'];
const fold=(s:string)=>s.normalize('NFD').replace(/\p{M}/gu,'').toLocaleLowerCase('es');
const dayPattern=/^\d{4}-\d{2}-\d{2}$/;
/** A real calendar day (2026-02-30 is not). */
export function validDay(value:string):boolean {
  if(!dayPattern.test(value))return false;
  const d=new Date(`${value}T00:00:00Z`);return !Number.isNaN(d.getTime())&&d.toISOString().slice(0,10)===value;
}
export const weekdayOf=(fecha:string)=>weekdays[new Date(`${fecha}T00:00:00Z`).getUTCDay()]!;
export const ddmm=(fecha:string)=>`${fecha.slice(8,10)}/${fecha.slice(5,7)}`;
export const ddmmyyyy=(fecha:string)=>`${ddmm(fecha)}/${fecha.slice(0,4)}`;
const oneLine=(s:string)=>s.replace(/[\p{Cc}\u2028\u2029]+/gu,' ').replace(/\s+/g,' ').trim();
const clock=(value:string|undefined):string|undefined=>{
  const m=/^(\d{1,2}):(\d{2})$/.exec((value??'').trim());
  if(!m||Number(m[1])>23||Number(m[2])>59)return undefined;
  return `${m[1]!.padStart(2,'0')}:${m[2]}`;
};

/**
 * Validates and normalizes the model's days: real dates (anything else is refused), valid hours (an invalid hour is dropped
 * with a warning, the activity stays), a repeated day joins its items, days in date order, items in message order.
 */
export function normalizeDays(raw:readonly RawItineraryDay[]):{days:ItineraryDay[];warnings:string[]} {
  const warnings:string[]=[];const byDay=new Map<string,ItineraryDay>();
  for(const day of raw) {
    if(!validDay(day.fecha))throw new NotesError('itinerary_date');
    const items:ItineraryItem[]=[];
    for(const item of day.items) {
      const texto=oneLine(item.texto).replace(/^[-*•]\s+/,'').slice(0,maxItemChars);
      if(!texto)continue;
      const hora=clock(item.hora);let fin=clock(item.fin);
      if(item.hora?.trim()&&!hora)warnings.push(`${ddmm(day.fecha)}: la hora «${oneLine(item.hora).slice(0,12)}» no es válida; dejé «${texto.slice(0,40)}» sin hora`);
      if(item.fin?.trim()&&(!fin||!hora)){warnings.push(`${ddmm(day.fecha)}: descarté la hora de fin de «${texto.slice(0,40)}»`);fin=undefined;}
      if(!hora)fin=undefined;
      items.push({...(hora?{hora}:{}),...(fin?{fin}:{}),texto});
    }
    const titulo=oneLine(day.titulo??'').replace(/^:\s*/,'').slice(0,maxTitleChars);
    const seen=byDay.get(day.fecha);
    if(seen) {
      warnings.push(`El ${ddmm(day.fecha)} venía repetido: uní sus actividades`);
      seen.items.push(...items);if(!seen.titulo&&titulo)seen.titulo=titulo;
    } else byDay.set(day.fecha,{fecha:day.fecha,...(titulo?{titulo}:{}),items});
  }
  const days=[...byDay.values()].sort((a,b)=>a.fecha<b.fecha?-1:a.fecha>b.fecha?1:0);
  if(days.some(d=>d.items.length>maxItineraryItems))throw new NotesError('itinerary_size');
  return {days,warnings};
}

export const itemLine=(i:ItineraryItem)=>`- ${i.hora?`${i.hora}${i.fin?` a ${i.fin}`:''} `:''}${i.texto}`;
export const dayHeading=(d:ItineraryDay)=>`## ${weekdayOf(d.fecha)} ${ddmmyyyy(d.fecha)}${d.titulo?`: ${d.titulo}`:''}`;
const renderDay=(d:ItineraryDay,nl:string)=>`${[dayHeading(d),...d.items.map(itemLine)].join(nl)}${nl}${nl}`;

interface Section {raw:string;date?:string;title?:string}
const headingDay=/^##[ \t]+(?:\p{L}+[ \t]+)?(\d{1,2})\/(\d{1,2})(?:\/(\d{4}))?[ \t]*(?::[ \t]*(.*?))?[ \t]*\r?\n?$/u;
/** The `inicio:` of the frontmatter, used for headings without a year. */
export function frontValue(frontmatter:string,key:string):string|undefined {
  const m=new RegExp(`^${key}:[ \\t]*(.*?)[ \\t]*\\r?$`,'mi').exec(frontmatter);
  const v=m?.[1]?.replace(/^["']|["']$/g,'').trim();return v||undefined;
}
/** Splits the body into the header (before the first «## ») and one section per «## » line, byte for byte. Code fences hide headings. */
function sections(body:string,inicio:string|undefined):Section[] {
  const lines=body.split(/(?<=\n)/);const out:Section[]=[{raw:''}];let fence=false;
  for(const line of lines) {
    if(/^[ \t]*(```|~~~)/.test(line))fence=!fence;
    if(!fence&&/^##[ \t]/.test(line))out.push({raw:line,...dayOfHeading(line,inicio)});
    else out.at(-1)!.raw+=line;
  }
  return out;
}
function dayOfHeading(line:string,inicio:string|undefined):{date?:string;title?:string} {
  const m=headingDay.exec(line);if(!m)return {};
  const dd=m[1]!.padStart(2,'0'),mm=m[2]!.padStart(2,'0');
  let year=m[3];
  if(!year) {
    // Without a year, the stay's start decides it; a month before the start's month is the next year (December to January).
    if(!inicio||!validDay(inicio))return {};
    year=String(Number(inicio.slice(0,4))+(Number(mm)<Number(inicio.slice(5,7))?1:0));
  }
  const date=`${year}-${mm}-${dd}`;
  return validDay(date)?{date,...(m[4]?{title:m[4]}:{})}:{};
}

export interface MergePlan {changed:string[];created:string[];kept:string[];removed:string[]}
/** Which days a merge touches, from the existing note text (undefined: a new note). */
export function planMerge(current:string|undefined,days:readonly ItineraryDay[],modo:'agregar'|'reemplazar'):MergePlan {
  const existing=current===undefined?[]:existingDays(current);
  const sent=new Set(days.map(d=>d.fecha));
  return {
    changed:days.map(d=>d.fecha),created:days.filter(d=>!existing.includes(d.fecha)).map(d=>d.fecha),
    kept:modo==='agregar'?existing.filter(d=>!sent.has(d)):[],removed:modo==='reemplazar'?existing.filter(d=>!sent.has(d)):[],
  };
}
function existingDays(current:string):string[] {
  const {frontmatter,body}=splitFront(current);
  return [...new Set(sections(body,frontValue(frontmatter,'inicio')).flatMap(s=>s.date?[s.date]:[]))].sort();
}
function splitFront(text:string):{frontmatter:string;body:string} {
  const match=/^---\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/.exec(text);
  return match?{frontmatter:match[0],body:text.slice(match[0].length)}:{frontmatter:'',body:text};
}

/** The title line «# Itinerario X: DD/MM al DD/MM/AAAA» (or with two years), only when the note already has that exact shape. */
const rangeText=(inicio:string,fin:string)=>inicio.slice(0,4)===fin.slice(0,4)?`${ddmm(inicio)} al ${ddmmyyyy(fin)}`:`${ddmmyyyy(inicio)} al ${ddmmyyyy(fin)}`;
const titlePattern=/^(# Itinerario .+?: )\d{2}\/\d{2}(?:\/\d{4})? al \d{2}\/\d{2}\/\d{4}([ \t]*\r?)$/m;

function frontmatterFor(existing:string,nl:string,set:Record<string,string>,defaults:Record<string,string>):string {
  if(!existing) {
    const all={...defaults,...set};
    return `---${nl}${['tipo','ciudad','inicio','fin','actualizado','tags'].filter(k=>all[k]!==undefined).map(k=>`${k}: ${all[k]}`).join(nl)}${nl}---${nl}`;
  }
  const lines=existing.split(/(?<=\n)/);
  const closeIndex=lines.findIndex((l,i)=>i>0&&/^---[ \t]*\r?\n?$/.test(l));
  const body=lines.slice(1,closeIndex);let tail=lines.slice(closeIndex);
  const has=(k:string)=>body.some(l=>new RegExp(`^${k}:`,'i').test(l));
  // Keys the user added stay untouched; dates are rewritten, missing basics are added.
  const rewritten=body.map(l=>{const k=Object.keys(set).find(key=>new RegExp(`^${key}:`,'i').test(l));return k?`${k}: ${set[k]}${l.endsWith('\r\n')?'\r\n':'\n'}`:l;});
  if(rewritten.length&&!/\n$/.test(rewritten.at(-1)!))rewritten[rewritten.length-1]+=nl;
  const added=[...Object.entries(set),...Object.entries(defaults)].filter(([k])=>!has(k)).map(([k,v])=>`${k}: ${v}${nl}`);
  tail=tail.length?tail:[`---${nl}`];
  return [lines[0]!,...rewritten,...added,...tail].join('');
}

/**
 * Builds the note text. `modo` agregar replaces only the days sent and keeps every other line byte for byte (header,
 * other days, sub-items, «Opcional:» lines, sections that are not days); reemplazar replaces every day.
 */
export function buildItinerary(current:string|undefined,args:{ciudad:string;days:readonly ItineraryDay[];modo:'agregar'|'reemplazar';today:string}):string {
  const {days,modo}=args;
  const nl=current?.includes('\r\n')?'\r\n':'\n';
  const {frontmatter,body}=current===undefined?{frontmatter:'',body:''}:splitFront(current);
  const parts=current===undefined?[{raw:''}] as Section[]:sections(body,frontValue(frontmatter,'inicio'));
  const isDay=(s:Section)=>s.date!==undefined;
  const sent=new Map(days.map(d=>[d.fecha,d]));
  const out:Section[]=[];const used=new Set<string>();
  if(modo==='agregar') {
    for(const s of parts) {
      if(s.date&&sent.has(s.date)) {
        if(used.has(s.date))continue;
        used.add(s.date);const d=sent.get(s.date)!;
        // The user's title for a day stays unless the new message brings one.
        const day={...d,...(d.titulo||!s.title?{}:{titulo:s.title})};
        out.push({raw:renderDay(day,nl),date:s.date,title:day.titulo});
      } else out.push(s);
    }
  } else {
    let at=-1;
    for(const s of parts) {
      if(isDay(s)){if(at<0)at=out.length;continue;}
      out.push(s);
    }
    if(at<0)at=1;
    out.splice(at,0,...days.map(d=>{used.add(d.fecha);return {raw:renderDay(d,nl),date:d.fecha,title:d.titulo};}));
  }
  for(const d of days) {
    if(used.has(d.fecha))continue;
    const next=out.findIndex(s=>s.date!==undefined&&s.date>d.fecha);
    const lastDay=out.map(isDay).lastIndexOf(true);
    out.splice(next>=0?next:lastDay>=0?lastDay+1:1,0,{raw:renderDay(d,nl),date:d.fecha,title:d.titulo});
  }
  // Every section but the last ends with a blank line, even when it was the last one before an insertion.
  let text='';
  for(let i=0;i<out.length;i++) {
    let raw=out[i]!.raw;
    const next=out[i+1];
    if(next&&raw&&!new RegExp(`(?:\\r?\\n){2}$`).test(raw))raw+=(/\n$/.test(raw)?'':nl)+nl;
    text+=raw;
  }
  const allDays=out.flatMap(s=>s.date?[s.date]:[]).sort();
  const startFront=frontValue(frontmatter,'inicio'),endFront=frontValue(frontmatter,'fin');
  const lo=[...allDays,...(modo==='agregar'&&startFront&&validDay(startFront)?[startFront]:[])].sort()[0]!;
  const hi=[...allDays,...(modo==='agregar'&&endFront&&validDay(endFront)?[endFront]:[])].sort().at(-1)!;
  const front=frontmatterFor(frontmatter,nl,{inicio:lo,fin:hi,actualizado:args.today},{tipo:'itinerario',ciudad:args.ciudad,tags:'[europa, itinerario]'});
  // A new note gets its title; an existing one keeps its own header, and its title line follows the range only if it has the usual shape.
  let header=out[0]!.raw;
  if(current===undefined)header=`# Itinerario ${args.ciudad}: ${rangeText(lo,hi)}${nl}${nl}`;
  else if(titlePattern.test(header))header=header.replace(titlePattern,(_,a:string,tailText:string)=>`${a}${rangeText(lo,hi)}${tailText}`);
  const rest=text.slice(out[0]!.raw.length);
  let full=front+(current===undefined||!frontmatter?nl:'')+header+rest;
  // Generated content at the very end carries exactly one final newline.
  if(out.at(-1)&&days.some(d=>d.fecha===out.at(-1)!.date))full=full.replace(/(?:\r?\n)+$/,nl);
  return full;
}

/** Existing hand-written notes are matched by file name ignoring accents and case. */
export const itineraryFileName=(ciudad:string)=>`Itinerario - ${ciudad}.md`;
export const sameName=(a:string,b:string)=>fold(a)===fold(b);

/** Days stored in a pending draft: always re-validated, never trusted. */
export function parseDays(json:string|undefined):{days:ItineraryDay[];warnings:string[]} {
  let raw:unknown;
  try {raw=JSON.parse(json??'');}catch {throw new NotesError('invalid');}
  if(!Array.isArray(raw)||!raw.length||raw.length>maxItineraryDays)throw new NotesError('itinerary_size');
  const days:RawItineraryDay[]=raw.map(d=>{
    const o=(d&&typeof d==='object'?d:{}) as Record<string,unknown>;
    if(typeof o.fecha!=='string'||!Array.isArray(o.items))throw new NotesError('invalid');
    return {fecha:o.fecha,...(typeof o.titulo==='string'?{titulo:o.titulo}:{}),items:o.items.map(i=>{
      const it=(i&&typeof i==='object'?i:{}) as Record<string,unknown>;
      return {...(typeof it.hora==='string'?{hora:it.hora}:{}),...(typeof it.fin==='string'?{fin:it.fin}:{}),texto:typeof it.texto==='string'?it.texto:''};
    })};
  });
  return normalizeDays(days);
}

/**
 * Offer to put the timed activities in Calendar (T-057). Zones of the usual European cities (folded names); an unknown city
 * gets no offer. Only items with an hour are offered; the end defaults to one hour.
 */
const cityZones:Record<string,string>={
  lisboa:'Europe/Lisbon',oporto:'Europe/Lisbon',porto:'Europe/Lisbon',londres:'Europe/London',london:'Europe/London',dublin:'Europe/Dublin',
  madrid:'Europe/Madrid',barcelona:'Europe/Madrid',sevilla:'Europe/Madrid',valencia:'Europe/Madrid',
  paris:'Europe/Paris',niza:'Europe/Paris',lyon:'Europe/Paris',berlin:'Europe/Berlin',munich:'Europe/Berlin',hamburgo:'Europe/Berlin',
  amsterdam:'Europe/Amsterdam',bruselas:'Europe/Brussels',brujas:'Europe/Brussels',roma:'Europe/Rome',milan:'Europe/Rome',venecia:'Europe/Rome',florencia:'Europe/Rome',napoles:'Europe/Rome',
  praga:'Europe/Prague',viena:'Europe/Vienna',budapest:'Europe/Budapest',zurich:'Europe/Zurich',ginebra:'Europe/Zurich',copenhague:'Europe/Copenhagen',
  estocolmo:'Europe/Stockholm',oslo:'Europe/Oslo',varsovia:'Europe/Warsaw',cracovia:'Europe/Warsaw',atenas:'Europe/Athens',estambul:'Europe/Istanbul',
};
export const cityZone=(ciudad:string):string|undefined=>cityZones[fold(ciudad).trim()];
export interface TimedEvent {fecha:string;hora:string;fin?:string;texto:string}
export const timedEvents=(days:readonly ItineraryDay[]):TimedEvent[]=>days.flatMap(d=>d.items.flatMap(i=>i.hora?[{fecha:d.fecha,hora:i.hora,...(i.fin?{fin:i.fin}:{}),texto:i.texto}]:[]));
/** Parts of at most `max` events: whole days while they fit; a day that does not fit is split so no part has a single event unless it is the last. */
export function chunkEvents(events:readonly TimedEvent[],max:number):{part:TimedEvent[];rest:TimedEvent[]} {
  if(events.length<=max)return {part:[...events],rest:[]};
  const days=[...new Set(events.map(e=>e.fecha))];let count=0;
  for(const day of days) {const n=events.filter(e=>e.fecha===day).length;if(count+n>max)break;count+=n;}
  if(count<2)count=max;
  return {part:events.slice(0,count),rest:events.slice(count)};
}
/** Calendar fields of one event in the city's local time: 10:00 in Berlin on 04/01 is 10:00 CET. */
export function eventFields(e:TimedEvent,zone:string,notePath:string):Record<string,string> {
  const start=zonedInstant(e.fecha,e.hora,zone);let end=e.fin?zonedInstant(e.fecha,e.fin,zone):undefined;
  if(!end||end.getTime()<=start.getTime())end=new Date(start.getTime()+3600000);
  return {title:e.texto.slice(0,120),start:start.toISOString(),end:end.toISOString(),timezone:zone,kind:'otro',calendar:'Principal',_note:notePath};
}
