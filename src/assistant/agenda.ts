import type { AgendaKind,AgendaPeriod } from './contracts.js';
import type { NoteSearch } from '../notes/service.js';
import { localDay,nextDay,shiftDay,zonedInstant } from '../automations/time.js';

const fold=(text:string)=>text.normalize('NFD').replace(/\p{M}/gu,'').toLowerCase();

const months=['enero','febrero','marzo','abril','mayo','junio','julio','agosto','septiembre','octubre','noviembre','diciembre'];
const instant=(day:string,zone:string,at='00:00')=>zonedInstant(day,at,zone).toISOString();
/** Last local day a range covers: every range ends at the same local hour it starts, so it is the day before the end's day. */
const lastDayOf=(end:string|number,zone:string)=>shiftDay(localDay(new Date(end),zone),-1);
/** The saved `calendar.day_start` («HH:MM») when it is valid, else midnight. */
export const validDayStart=(value:string|undefined):string=>{const m=/^(\d{2}):(\d{2})$/.exec(value??'');return m&&Number(m[1])<24&&Number(m[2])<60?value!:'00:00';};
const dayValid=(s:string)=>/^\d{4}-\d{2}-\d{2}$/.test(s)&&Number.isFinite(Date.parse(s))&&new Date(`${s}T12:00:00Z`).toISOString().slice(0,10)===s;
export interface AgendaRange {start:string;end:string;label:string;defaulted:boolean;zone?:string;dayStart?:string}
/** «del 1/11 al 31/12»: local days in the user's zone, never ISO instants or the zone name. */
export function humanRange(start:string,end:string,zone:string):string {
  const d=(day:string)=>{const [,m,dd]=day.split('-');return `${Number(dd)}/${Number(m)}`;};
  const first=d(localDay(new Date(start),zone)),last=d(lastDayOf(end,zone));
  return first===last?`el ${first}`:`del ${first} al ${last}`;
}
// After «final de»: a time word or a determiner means «the end of …» («final de la semana», «final de este mes», «final de todo»).
const timeWord=`(?:mes|semana|ano|dia|cuatrimestre|semestre|${months.join('|')}|la|las|el|los|lo|este|esta|estos|estas|ese|esa|esos|esas|aquel|aquella|todo|toda|todos|todas|un|una|unos|unas|mi|mis|tu|tus|su|sus|nuestro|nuestra|cada|otro|otra)`;
const kindRe=(plural:string,singular:string)=>new RegExp(`(?:^|[^\\p{L}])${plural}(?=$|[^\\p{L}])|(?:^|[^\\p{L}])${singular}\\s+del?\\s+(?!${timeWord}(?=$|[^\\p{L}]))\\p{L}`,'u');
/** The five event kinds Gemini may name, in canonical order. */
const kindOrder:AgendaKind[]=['final','parcial','examen','entrega','cursada'];
const examKinds:AgendaKind[]=['final','parcial','examen'];
const kindStem:Record<AgendaKind,RegExp>={final:/^final(?:es)?$/,parcial:/^parcial(?:es)?$/,examen:/^examen(?:es)?$/,entrega:/^entregas?$/,cursada:/^cursadas?$/};
const kindInText:Record<AgendaKind,(folded:string)=>boolean>={
  final:n=>kindRe('finales','final').test(n),parcial:n=>kindRe('parciales','parcial').test(n),
  examen:n=>/(?:^|[^\p{L}])examen(?:es)?(?=$|[^\p{L}])/u.test(n),
  entrega:n=>kindRe('entregas','entrega').test(n),cursada:n=>kindRe('cursadas','cursada').test(n),
};
const escapeRe=(text:string)=>text.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
/**
 * Validator, not detector: Gemini names the kinds with a literal quote («cita»); a kind survives only if the quote appears
 * in THIS message as whole words, contains the kind's own word, and passes the whole-word rule (plurals always; singular
 * «final»/«parcial»/«entrega»/«cursada» only before a subject, never «al final del mes»; «examen» in either number).
 * Decisions 2026-11-24 (live T-035) and 2026-11-25 (T-041). Kinds are never inherited from a previous turn.
 */
export function kindEvidence(text:string,tipos:ReadonlyArray<{tipo:AgendaKind;cita:string}>):AgendaKind[] {
  const n=fold(text),accepted=new Set<AgendaKind>();
  for(const {tipo,cita} of tipos) {
    const quote=fold(cita).trim();
    if(!quote||!kindStem[tipo])continue;
    if(!new RegExp(`(?:^|[^\\p{L}])${escapeRe(quote)}(?=$|[^\\p{L}])`,'u').test(n))continue;
    if(!quote.split(/[^\p{L}]+/u).some(word=>kindStem[tipo].test(word)))continue;
    if(kindInText[tipo](n))accepted.add(tipo);
  }
  return kindOrder.filter(kind=>accepted.has(kind));
}
/**
 * Same quote check for the kind of a NEW event (T-050). Looser than kindEvidence because the preview is confirmed: «Final Física» and
 * «es un final» count; «al final», «la final», «final de mes», «tiempo parcial» and «no es un final» do not.
 */
export function eventKindEvidence(text:string,tipo:AgendaKind,cita?:string):string|undefined {
  const n=fold(text);
  // The quote only helps the model point at the word; the decision is the user's own text below. A quote that does not
  // appear as written («final» for «los finales», live 2026-12-04) no longer hides a kind word that is really there.
  void cita;
  const denied=/(?:^|[^\p{L}])no\s+(?:es|era|sea)\s+(?:(?:un|una|el|la)\s+)?$/u;
  const before=tipo==='final'?/(?:^|[^\p{L}])(?:al|la|las|a|hasta\s+el)\s+$/u:tipo==='parcial'?/(?:^|[^\p{L}])(?:tiempo|jornada|media\s+jornada)\s+$/u:undefined;
  const after=tipo==='final'?new RegExp(`^\\s+del?\\s+${timeWord}(?=$|[^\\p{L}])`,'u'):undefined;
  for(const m of n.matchAll(/\p{L}+/gu)) {
    if(!kindStem[tipo].test(m[0]))continue;
    const prev=n.slice(0,m.index),next=n.slice(m.index+m[0].length);
    if(!denied.test(prev)&&!before?.test(prev)&&!after?.test(next))return m[0];
  }
  return undefined;
}
/** Exam kinds a previous-shape Gemini answer implies (only the three the old detector knew), validated with the same evidence rule. */
export function legacyExamKinds(text:string):AgendaKind[] {
  const words=[...fold(text).matchAll(/(?:^|[^\p{L}])(final(?:es)?|parcial(?:es)?|examen(?:es)?)(?=$|[^\p{L}])/gu)].map(m=>m[1]!);
  return kindEvidence(text,words.map(w=>({tipo:(w.startsWith('final')?'final':w.startsWith('parcial')?'parcial':'examen') as AgendaKind,cita:w})));
}
/** Only these kinds move notes: a plain agenda question is Calendar only. */
export const hasExamKind=(kinds:ReadonlyArray<AgendaKind>)=>kinds.some(k=>examKinds.includes(k));
/** The user wrote «notas» (whole word): evidence for destino notas/ambos. */
export const mentionsNotes=(text:string)=>/(?:^|[^\p{L}])notas?(?=$|[^\p{L}])/u.test(fold(text));

/** Longest range one query may cover (decision 2026-11-23). */
export const AGENDA_MAX_DAYS=92;
const dow=(day:string)=>new Date(`${day}T12:00:00Z`).getUTCDay();
const monthStart=(year:number,month0:number)=>new Date(Date.UTC(year,month0,1)).toISOString().slice(0,10);
/**
 * Local days of the user's zone from a relative period, never from the model's instants. Weeks run Monday to Sunday:
 * «esta semana» is today to Sunday, «la semana que viene» next Monday to Sunday (decision 2026-11-24); «próximos N días»
 * is N days counting today (n=7 on Tuesday: Tuesday to the next Monday); months are whole months from local midnight; no period is the next 30 days (defaulted).
 * Undefined when the period lacks what its type needs (the engine then asks).
 */
export function periodToRange(period:AgendaPeriod,now:Date,zone:string,dayStart='00:00'):AgendaRange|undefined {
  const today=localDay(now,zone),[year,month]=today.split('-').map(Number) as [number,number];
  const toMonday=((8-dow(today))%7)||7;
  let start=today,end:string,defaulted=false;
  switch(period.tipo) {
    case 'hoy':end=nextDay(today);break;
    case 'mañana':start=nextDay(today);end=nextDay(start);break;
    case 'pasado_mañana':start=shiftDay(today,2);end=nextDay(start);break;
    case 'esta_semana':end=shiftDay(today,toMonday);break;
    case 'semana_que_viene':start=shiftDay(today,toMonday);end=shiftDay(start,7);break;
    case 'este_mes':start=monthStart(year,month-1);end=monthStart(year,month);break;
    case 'mes_que_viene':start=monthStart(year,month);end=monthStart(year,month+1);break;
    case 'hasta_fin_de_mes':end=monthStart(year,month);break;
    case 'proximos_dias':
      if(!Number.isInteger(period.n)||period.n!<1||period.n!>AGENDA_MAX_DAYS)return undefined;
      end=shiftDay(today,period.n!);break;
    case 'meses': {
      const list=period.meses;
      if(!list?.length||list.length>12||list.some(m=>!Number.isInteger(m)||m<1||m>12))return undefined;
      // The first month is its next occurrence (this year if it has not ended); each later one follows in listed order.
      let y=list[0]!>=month?year:year+1,last=list[0]!;
      start=monthStart(y,last-1);
      for(const m of list.slice(1)){if(m<last)y++;last=m;}
      end=monthStart(y,last);break;
    }
    case 'fechas': {
      const from=period.desde,to=period.hasta??period.desde;
      if(!from||!to||!dayValid(from)||!dayValid(to)||to<from)return undefined;
      start=from;end=nextDay(to);break;
    }
    case 'sin_periodo':end=shiftDay(today,30);defaulted=true;break;
    default:return undefined;
  }
  const s=instant(start,zone,dayStart),e=instant(end,zone,dayStart);
  return {start:s,end:e,label:humanRange(s,e,zone),defaulted,zone,dayStart};
}
/** Whole local days a range covers (end exclusive), independent of DST. */
export function rangeDays(range:AgendaRange):number {
  const zone=range.zone??'UTC';
  return Math.round((Date.parse(`${localDay(new Date(range.end),zone)}T12:00:00Z`)-Date.parse(`${localDay(new Date(range.start),zone)}T12:00:00Z`))/86400000);
}
/** The same range cut to the longest allowed length (the offer after «too long»). */
export function capRange(range:AgendaRange):AgendaRange {
  const zone=range.zone??'UTC',first=localDay(new Date(range.start),zone);
  const end=instant(shiftDay(first,AGENDA_MAX_DAYS),zone,range.dayStart);
  return {...range,end,label:humanRange(range.start,end,zone)};
}
function periodDescription(period:AgendaPeriod):string {
  switch(period.tipo) {
    case 'hoy':return 'de hoy';
    case 'mañana':return 'de mañana';
    case 'pasado_mañana':return 'de pasado mañana';
    case 'esta_semana':return 'de esta semana';
    case 'semana_que_viene':return 'de la semana que viene';
    case 'este_mes':return 'de este mes';
    case 'mes_que_viene':return 'del mes que viene';
    case 'hasta_fin_de_mes':return 'hasta fin de mes';
    case 'proximos_dias':return `de los próximos ${period.n} días`;
    case 'meses': {
      const names=(period.meses??[]).map(m=>months[m-1]??'');
      return `de ${names.length>1?`${names.slice(0,-1).join(', ')} y ${names.at(-1)}`:names[0]}`;
    }
    case 'sin_periodo':return 'de los próximos 30 días';
    default:return '';
  }
}
/** Low-certainty question, built only from the period already converted to dates; never from the model's free text. */
export function confirmationQuestion(period:AgendaPeriod,range:AgendaRange):string {
  const what=period.tipo==='fechas'?`: ${range.label}`:` ${periodDescription(period)} (${range.label})`;
  return `Entendí que querés ver la agenda${what}, ¿es así?`;
}
/**
 * Written dates in the user's own text («del 20/11 al 5/12», «10 de diciembre», «2026-12-10»), in order. Used only to
 * cross-check the model's desde/hasta, never to compute a range.
 */
export interface WrittenDate {y?:number;m:number;d:number}
const dateToken=new RegExp(`\\b(\\d{4})-(\\d{1,2})-(\\d{1,2})\\b|\\b(\\d{1,2})\\s+(?:de\\s+)?(${months.join('|')})(?:\\s+(?:de(?:l)?\\s+)?(\\d{4}))?\\b|\\b(\\d{1,2})[/-](\\d{1,2})(?:[/-](\\d{2,4}))?\\b(?!\\s*(?:hs?\\b|horas?\\b|am\\b|pm\\b|:))`,'g');
export function writtenDates(text:string,year:number):{dates:WrittenDate[];impossible:boolean} {
  const dates:WrittenDate[]=[];let impossible=false;
  for(const m of fold(text).matchAll(dateToken)) {
    const iso=m[1]!==undefined,named=m[5]!==undefined;
    const y=iso?Number(m[1]):named?(m[6]?Number(m[6]):undefined):(m[9]?(m[9].length===2?2000+Number(m[9]):Number(m[9])):undefined);
    const mo=iso?Number(m[2]):named?months.indexOf(m[5]!)+1:Number(m[8]),d=iso?Number(m[3]):named?Number(m[4]):Number(m[7]);
    const years=y===undefined?[year,year+1]:[y];
    if(!years.some(yy=>dayValid(`${yy}-${String(mo).padStart(2,'0')}-${String(d).padStart(2,'0')}`))){impossible=true;continue;}
    dates.push({y,m:mo,d});
  }
  return {dates,impossible};
}
/**
 * «ok»: no written dates, or the model's desde/hasta match the first and last one; «mismatch»: dates written but the
 * period is not those dates; «impossible»: a written date that does not exist («31 de febrero»). Anything but «ok» lowers the
 * certainty to «baja» and the backend asks.
 */
export function checkWrittenDates(text:string,period:AgendaPeriod,now:Date,zone:string):'ok'|'mismatch'|'impossible' {
  const written=writtenDates(text,Number(localDay(now,zone).slice(0,4)));
  if(written.impossible)return 'impossible';
  if(!written.dates.length)return 'ok';
  if(period.tipo!=='fechas'||!period.desde)return 'mismatch';
  const same=(w:WrittenDate,iso:string)=>{const [yy,mm,dd]=iso.split('-').map(Number);return w.m===mm&&w.d===dd&&(w.y===undefined||w.y===yy);};
  return same(written.dates[0]!,period.desde)&&same(written.dates.at(-1)!,period.hasta??period.desde)?'ok':'mismatch';
}
/** What the backend remembers of a proposed query between the question and the user's «sí» (no IDs, no free text). */
export interface AgendaProposal {first:string;last:string;kinds:AgendaKind[];destino:'calendar'|'notas'|'ambos';notes:boolean;defaulted:boolean}
export const proposalMarker=(p:AgendaProposal)=>`[agenda propuesta: del=${p.first}; al=${p.last}; tipos=${p.kinds.join(',')}; destino=${p.destino}; notas=${p.notes?1:0}; def=${p.defaulted?1:0}]`;
export function parseProposal(stored:string|null|undefined):AgendaProposal|undefined {
  const m=/^\[agenda propuesta: del=(\d{4}-\d{2}-\d{2}); al=(\d{4}-\d{2}-\d{2}); tipos=([a-z,]*); destino=(calendar|notas|ambos); notas=([01]); def=([01])\]$/.exec(stored?.trim()??'');
  if(!m||!dayValid(m[1]!)||!dayValid(m[2]!)||m[2]!<m[1]!)return undefined;
  const kinds=m[3]!.split(',').filter(Boolean);
  if(kinds.some(k=>!kindOrder.includes(k as AgendaKind)))return undefined;
  return {first:m[1]!,last:m[2]!,kinds:kinds as AgendaKind[],destino:m[4] as AgendaProposal['destino'],notes:m[5]==='1',defaulted:m[6]==='1'};
}
export function proposalRange(p:AgendaProposal,zone:string,dayStart='00:00'):AgendaRange {
  const start=instant(p.first,zone,dayStart),end=instant(nextDay(p.last),zone,dayStart);
  return {start,end,label:humanRange(start,end,zone),defaulted:p.defaulted,zone,dayStart};
}
export const rangeFirstLast=(range:AgendaRange)=>{const zone=range.zone??'UTC';return {first:localDay(new Date(range.start),zone),last:lastDayOf(range.end,zone)};};

/** Remove event kinds and dates so a requested final cannot exclude a contradictory parcial of the same subject. */
export function agendaKeywords(text:string):string {
  const skip=new Set('a al de del el la las los un una unos unas y o en para por que cuando cuanto cuales cual dia dias fecha fechas tengo tenemos hay es son sera seran dentro entre desde hasta hoy manana proximos proximo proxima proximas esta este mes semana ano agenda calendario calendar notas nota busca buscar buscame decime dime mostrame muestra mostrar revisa revisame fijate consulta consultar quiero necesito mi mis saber ver finales final parciales parcial examenes examen eventos evento turno turnos reuniones reunion'.split(' '));
  const cleaned=fold(text).replace(/\b\d{4}-\d{2}-\d{2}\b|\b\d{1,2}[/-]\d{1,2}(?:[/-]\d{4})?\b/g,' ')
    .replace(new RegExp(`\\b\\d{1,2}\\s+(?:de\\s+)?(?:${months.join('|')})(?:\\s+(?:de\\s+)?20\\d{2})?\\b`,'g'),' ');
  return [...new Set(cleaned.split(/[^\p{L}\p{N}]+/u).filter(w=>w&&!skip.has(w)&&!months.includes(w)&&!/^20\d{2}$/.test(w)))].slice(0,8).join(' ').slice(0,160);
}
/**
 * Dates a note line mentions, as YYYY-MM-DD («20/11/2026», «2026-11-20», «21 de noviembre»). Without a year, the year of
 * the range that puts the date inside it, else the range's first year.
 */
export function lineDates(line:string,first:string,last:string):string[] {
  const n=fold(line),out:string[]=[];
  const add=(y:number|undefined,m:number,d:number)=>{
    const years=y?[y<100?2000+y:y]:[...new Set([Number(first.slice(0,4)),Number(last.slice(0,4))])];
    const days=years.map(yy=>`${yy}-${String(m).padStart(2,'0')}-${String(d).padStart(2,'0')}`).filter(dayValid);
    const inside=days.find(x=>x>=first&&x<=last);if(inside||days[0])out.push(inside??days[0]!);
  };
  let rest=n.replace(/\b(\d{4})-(\d{1,2})-(\d{1,2})\b/g,(_,y,m,d)=>{add(Number(y),Number(m),Number(d));return ' ';});
  rest=rest.replace(new RegExp(`\\b(\\d{1,2})\\s+de\\s+(${months.join('|')})(?:\\s+(?:de(?:l)?\\s+)?(\\d{4}))?`,'g'),(_,d,m,y)=>{add(y?Number(y):undefined,months.indexOf(m)+1,Number(d));return ' ';});
  rest.replace(/\b(\d{1,2})[/-](\d{1,2})(?:[/-](\d{2,4}))?\b/g,(_,d,m,y)=>{add(y?Number(y):undefined,Number(m),Number(d));return ' ';});
  return out;
}
/**
 * No model composes these facts: path, title, date and kind remain literal source data. The notes block appears only
 * when notes were consulted (the request named an exam kind), and keeps only lines dated inside the range or with no
 * recognisable date. Decision 2026-11-24 (live T-035).
 */
const itineraryDay=/^(\d{2}\/\d{2}\/\d{4}) · ([\s\S]*)$/;
export function composeAgenda(range:AgendaRange,calendar:string,notes:NoteSearch|undefined,notesError?:string):string {
  const lines=calendar.split('\n'),kept:string[]=[];
  for(const line of lines){if(kept.join('\n').length+line.length>1650)break;kept.push(line);}
  const calendarText=kept.join('\n')+(kept.length<lines.length?'\n…Calendar recortado; pedime un rango más corto.':'');
  let out=`Calendar · ${range.label}${range.defaulted?' (sin rango indicado: próximos 30 días)':''}\n${calendarText}`;
  if(!notes&&!notesError)return out;
  out+='\n\nNotas · citas literales:\n';
  const zone=range.zone??'UTC',first=localDay(new Date(range.start),zone),last=lastDayOf(range.end,zone);
  // Only an explicit range filters notes: «¿cuándo es el parcial de X?» (no range) keeps every dated line.
  const inRange=(quote:string)=>{if(range.defaulted)return true;const days=lineDates(quote,first,last);return !days.length||days.some(d=>d>=first&&d<=last);};
  const results=(notes?.results??[]).map(h=>{
    const all=h.datedLines??[h.excerpt];const keep=all.map((q,i)=>({q,c:h.datedContext?.[i]})).filter(x=>inRange(x.q));
    return {h,keep};
  }).filter(x=>x.keep.length);
  if(notesError)out+=notesError;
  else if(!results.length)out+=`${notes?.partial?'Búsqueda parcial: pueden faltar notas o líneas fechadas.\n':''}No encontré referencias fechadas en las notas para ese intervalo.`;
  else {
    if(notes!.partial)out+='Búsqueda parcial: pueden faltar notas o líneas fechadas.\n';
    for(const {h,keep} of results) {
      const path=h.path.length>160?`${h.path.slice(0,160)}… (ruta recortada)`:h.path;
      const quotes=keep.map(x=>x.q);let shown=0;
      // Itinerary notes (T-056): one header with the path, the day title, then the activities, without repeating the path
      // and quotes on every line (live test 23/12: too noisy). Activity text stays literal; only the layout changes.
      if(keep.some(x=>itineraryDay.test(x.q))) {
        const header=`Itinerario «${path}»:\n`;
        if(out.length+header.length>3500)break;
        out+=header;let day='',titled=false;
        for(const {q:quote,c:context} of keep) {
          // Frontmatter dates (inicio/fin/actualizado) are metadata, not plans: counted as handled, not shown.
          if(/^[a-z_]+:\s*\d{4}-\d{2}-\d{2}\s*$/i.test(quote)){shown++;continue;}
          const dated=itineraryDay.exec(quote);let line:string;
          if(!dated){const heading=/^#{1,6}\s/.test(quote);line=heading?`${quote.replace(/^#{1,6}\s+/,'')}\n`:`- Nota «${path}»: ${context?`«${context}» → `:''}«${quote}»\n`;titled=heading;if(!heading)day='';}
          else {
            // The day title (heading line) names the day; a bare date line only when the heading was not kept.
            // A loose dated line of the same note (not an activity) keeps the T-035 citation, so it never reads as one.
            const text=/^\s*[-*+]\s/.test(dated[2]!)?dated[2]!.trim():`- ${dated[2]!.trim()}`;
            line=`${dated[1]===day||titled?'':`${dated[1]}\n`}${text}\n`;day=dated[1]!;titled=false;
          }
          if(out.length+line.length>3500)break;
          out+=line;shown++;
        }
      }
      else for(const {q:quote,c:context} of keep) {
        // A bare dated line («Fecha: 21 de noviembre») goes with the nearest line above that says what it is; both literal.
        // A day from an itinerary heading (T-056) is derived by the code, not literal: it goes outside the quotes.
        const day=/^(\d{2}\/\d{2}\/\d{4}) · ([\s\S]*)$/.exec(quote);
        const line=`- Nota «${path}»: ${context?`«${context}» → `:''}${day?`${day[1]} · «${day[2]}»`:`«${quote}»`}\n`;
        if(out.length+line.length>3500)break;
        out+=line;shown++;
      }
      const omitted=(h.omittedLines??0)+quotes.length-shown;
      if(omitted) {
        const notice=`…Nota «${path}»: ${omitted} línea(s) fechada(s) omitida(s) por límite; pedime un tema más específico.\n`;
        if(out.length+notice.length<=3650)out+=notice;
        else {out+='…Hay más citas fechadas; pedime un tema más específico.\n';break;}
      }
      if(shown<quotes.length){out+='…Pueden quedar otras notas sin mostrar.\n';break;}
    }
  }
  return out.trimEnd();
}

/**
 * The message asks to delete events (T-048). Imperative or wish forms only: «qué eventos se cancelaron», «después de
 * cancelar el gimnasio» and negations («no borres nada», «sin borrar») are not requests. A leading «No,» that opens a new request is dropped first.
 */
export function asksToDeleteEvents(text:string):boolean {
  const n=fold(text).replace(/^\s*no\s*[,;:.-]\s*/,'').replace(/[¿?¡!.,;:]+/g,' ').replace(/\s+/g,' ').trim();
  const verb='(?:borr|elimin|sac|quit|cancel)';
  if(new RegExp(String.raw`\b(?:no|nunca|jamas|sin|ni)\s+(?:\w+\s+){0,2}?${verb}`).test(n))return false;
  const imperative=new RegExp(String.raw`^(?:(?:hola|nexo|por favor|porfa|ahora|ok|dale|entonces|y)\s+)*${verb}(?:a|ame|alo|alos|ala|alas|ar)\b`);
  const wish=new RegExp(String.raw`\b(?:quiero|necesito|queria|quisiera|me gustaria|podes|podrias|puedes|podria|hay que|tenes que|tienes que|pido|pedime)\s+(?:que\s+)?(?:me\s+)?(?:por favor\s+)?${verb}(?:ar|es|as|a|e)\b`);
  return imperative.test(n)||wish.test(n);
}
export const deleteNotAgendaReply='No borré nada ni leí tu agenda. Para borrar eventos necesito el título y, si son varios, hasta qué fecha (por ejemplo: «eliminá los eventos de trabajo hasta el 14 de diciembre»).';
export const agendaDeclinedReply='De acuerdo, no la muestro. Aclarame qué querés ver o hacer (por ejemplo un período, un tipo de evento o qué evento borrar).';
