import { createHash } from 'node:crypto';
import type { MemoryProposal } from './contracts.js';

/**
 * Pure helpers for the structured memories of T-042: nicknames («la facu» = calendar Facultad, «Análisis 3» = a notes folder)
 * and routines («los martes a las 19 es Bian»). They live in `assistant_memories` as category=preference, with a value of the
 * form `alias|<apodo>|calendar|<Nombre>`, `alias|<apodo>|folder|<ruta>` or `routine|<día>|<HH:MM>|<título>`. No IDs, only names.
 */
export const normalize=(value:string)=>value.normalize('NFD').replace(/\p{Diacritic}/gu,'').toLowerCase().replace(/[¿?¡!.,:;]/g,'').replace(/\s+/g,' ').trim();
const sensitive=/(contrase[nñ]a|password|secret|token|api.?key|credencial|clave|bearer|sk-[a-z0-9]|-----begin|\b\d{12,19}\b|\b\d{3}-\d{2}-\d{4}\b|diagn[oó]stic|medicaci[oó]n|enfermedad|salud|c[aá]ncer|diabetes|religio|pol[ií]tic|sexual|orientaci[oó]n|raza|[eé]tnic|biom[eé]tric|dni|pasaporte|tarjeta|bancari|cbu|cvu|domicilio|direcci[oó]n|tel[eé]fono|\S+@\S+|https?:\/\/\S+[?@])/i;
export const isSafeMemory=(text:string)=>text.length<=600&&!sensitive.test(text)&&!Array.from(text).some(char=>char.charCodeAt(0)<32&&!['\n','\r','\t'].includes(char));
const sha=(value:string)=>createHash('sha256').update(value).digest('hex');

export const DAYS=['lunes','martes','miércoles','jueves','viernes','sábado','domingo'] as const;
const dayPlural:Record<string,string>={lunes:'lunes',martes:'martes','miércoles':'miércoles',jueves:'jueves',viernes:'viernes','sábado':'sábados',domingo:'domingos'};
export const MAX_ALIASES=20,MAX_ROUTINES=20;
export type MemoryItem=
  |{kind:'alias';alias:string;target:'calendar'|'folder';name:string}
  |{kind:'routine';day:string;time:string;title:string};

const clean=(value:string)=>value.replace(/\s+/g,' ').trim();
const aliasShape=/^[\p{L}\p{N}][\p{L}\p{N} ._'-]{0,39}$/u;
const calendarShape=/^[\p{L}\p{N}][\p{L}\p{N} ._-]{0,39}$/u;
const hasControl=(text:string)=>Array.from(text).some(char=>char.charCodeAt(0)<32||char.charCodeAt(0)===127);
const titleShape={test:(text:string)=>/^[^|]{1,80}$/u.test(text)&&!hasControl(text)};
/** A vault-relative folder: no traversal, no hidden folders, no characters Git or Obsidian reject. */
export const validFolder=(path:string)=>path.length>=1&&path.length<=120&&!/[|\\:*?"<>#^[\]]/.test(path)&&!hasControl(path)
  &&path.split('/').every(part=>part.trim()===part&&part.length>0&&!part.startsWith('.'));

/** Weekday from free text («los martes», «Martes», «sábados»); undefined when it is not one. */
export function parseDay(text:string):string|undefined {
  const n=normalize(text).replace(/^(?:los|el|todos los|cada)\s+/,'');
  return DAYS.find(day=>{const d=normalize(day);return n===d||n===`${d}s`;});
}
/** «19», «19:30», «19hs», «7:05 hs» → «HH:MM»; undefined when it is not a valid hour. */
export function parseTime(text:string):string|undefined {
  const m=/^(\d{1,2})(?::(\d{2}))?\s*(?:hs?|horas?)?$/.exec(text.trim().toLowerCase());
  if(!m||Number(m[1])>23||Number(m[2]??0)>59)return undefined;
  return `${m[1]!.padStart(2,'0')}:${m[2]??'00'}`;
}

export const formatValue=(item:MemoryItem):string=>item.kind==='alias'?`alias|${item.alias}|${item.target}|${item.name}`:`routine|${item.day}|${item.time}|${item.title}`;
/** Parses and re-validates a stored value; anything else (including a hand-edited row) is not an item. */
export function parseValue(value:string|undefined):MemoryItem|undefined {
  if(!value)return undefined;
  const parts=value.split('|');if(parts.length!==4)return undefined;
  const [kind,a,b,c]=parts as [string,string,string,string];
  if(kind==='alias') {
    if(!aliasShape.test(a)||a!==clean(a)||(b!=='calendar'&&b!=='folder'))return undefined;
    if(b==='calendar'?!calendarShape.test(c):!validFolder(c))return undefined;
    return {kind:'alias',alias:a,target:b,name:c};
  }
  if(kind==='routine') {
    const day=parseDay(a),time=parseTime(b);
    if(!day||a!==day||!time||time!==b||!titleShape.test(c)||c!==clean(c))return undefined;
    return {kind:'routine',day,time,title:c};
  }
  return undefined;
}
/** Topic (≤ 80): one row per nickname and target, one per weekday and hour. Re-saving the same slot replaces it. */
export const topicOf=(item:MemoryItem):string=>item.kind==='alias'
  ?`alias.${sha(`${normalize(item.alias)}|${item.target}`).slice(0,12)}`
  :`routine.${sha(`${normalize(item.day)}|${item.time}`).slice(0,12)}`;
export const itemKind=(topic:string):'alias'|'routine'|undefined=>topic.startsWith('alias.')?'alias':topic.startsWith('routine.')?'routine':undefined;

/** What the user reads: castellano, never the internal key or the stored form. */
export function describeItem(item:MemoryItem):string {
  if(item.kind==='alias')return `“${item.alias}” es ${item.target==='calendar'?'el calendario':'la carpeta'} ${item.name}.`;
  return `Los ${dayPlural[item.day]} a las ${item.time}: ${item.title}.`;
}
export function briefItem(item:MemoryItem):string {
  if(item.kind==='alias')return `“${item.alias}” = ${item.target==='calendar'?'calendario':'carpeta'} ${item.name}`;
  return `los ${dayPlural[item.day]} a las ${item.time} = ${item.title}`;
}
/** The text to say after «olvidate de» to remove exactly this item. */
export const forgetHint=(item:MemoryItem)=>item.kind==='alias'?item.alias:item.title;

const escape=(value:string)=>value.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
/** Whole-word occurrence (accents and case ignored): «facu» is not inside «facultad». */
export const containsPhrase=(text:string,phrase:string)=>{
  const p=normalize(phrase);
  return p.length>0&&new RegExp(`(?<![a-z0-9])${escape(p)}(?![a-z0-9])`).test(normalize(text));
};
/**
 * The nickname of the wanted kind that appears in the text, as a whole word. With several, the longest wins
 * («análisis 3» before «análisis»); on a tie the most recently saved one (the order of `items`).
 */
export function findAlias(items:ReadonlyArray<MemoryItem>,text:string,target:'calendar'|'folder'):{alias:string;name:string}|undefined {
  let best:{alias:string;name:string}|undefined;
  for(const item of items) {
    if(item.kind!=='alias'||item.target!==target||!containsPhrase(text,item.alias))continue;
    if(!best||normalize(item.alias).length>normalize(best.alias).length)best={alias:item.alias,name:item.name};
  }
  return best;
}

export type Rejection='cita'|'de'|'destino'|'valor'|'dia'|'hora'|'inseguro';
export interface Destinations {
  /** Names of the configured calendars (Principal and the named extras), never IDs. */
  calendars:readonly string[];
  /** Canonical vault folder when it exists, otherwise undefined. */
  folder:(path:string)=>Promise<string|undefined>;
}
/**
 * The model's proposal is only a proposal: the quote and the nickname/day must be in the user's own words, the destination
 * must exist, the value must have the exact stored shape and be safe. `texts` are the user's current message and, for a
 * correction, the message it corrects.
 */
export async function validateProposal(texts:ReadonlyArray<string>,proposal:MemoryProposal,destinations:Destinations):Promise<{item:MemoryItem}|{rejected:Rejection}> {
  const said=(phrase:string)=>texts.some(text=>containsPhrase(text,phrase));
  const quote=normalize(proposal.cita);
  if(quote.length<3||!texts.some(text=>normalize(text).includes(quote)))return {rejected:'cita'};
  if(!said(proposal.de))return {rejected:'de'};
  if(![proposal.de,proposal.a,proposal.cita].every(isSafeMemory))return {rejected:'inseguro'};
  if(proposal.tipo==='rutina') {
    const day=parseDay(proposal.dia??''),time=parseTime(proposal.hora??''),title=clean(proposal.a);
    if(!day)return {rejected:'dia'};
    // The day the user wrote must be the one proposed («los martes» → martes).
    if(parseDay(proposal.de)!==day&&!said(day)&&!said(`${day}s`))return {rejected:'dia'};
    if(!time)return {rejected:'hora'};
    if(!titleShape.test(title))return {rejected:'valor'};
    const item:MemoryItem={kind:'routine',day,time,title};
    return isSafeMemory(formatValue(item))?{item}:{rejected:'inseguro'};
  }
  const alias=clean(proposal.de),name=clean(proposal.a);
  if(!aliasShape.test(alias))return {rejected:'valor'};
  const calendar=()=>destinations.calendars.find(c=>normalize(c)===normalize(name));
  const folder=async()=>validFolder(name.replace(/^\/+|\/+$/g,''))?destinations.folder(name.replace(/^\/+|\/+$/g,'')):undefined;
  let item:MemoryItem|undefined;
  if(proposal.destino!=='carpeta'&&calendar())item={kind:'alias',alias,target:'calendar',name:calendar()!};
  else if(proposal.destino!=='calendar') {const found=await folder();if(found)item={kind:'alias',alias,target:'folder',name:found};}
  if(!item)return {rejected:'destino'};
  if(!parseValue(formatValue(item)))return {rejected:'valor'};
  return isSafeMemory(formatValue(item))?{item}:{rejected:'inseguro'};
}

/** «Acordate de que…» / «recordá que…»: the user explicitly asks to remember something. */
export const asksToRemember=(text:string)=>/^(?:por favor\s+)?(?:acordate|acuerdate|recorda|recuerda)\s+(?:de\s+)?que\b/.test(normalize(text));
