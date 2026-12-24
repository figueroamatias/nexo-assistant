import { createHash } from 'node:crypto';
import { asUser, type Database, type Queryable } from '../providers/database.js';
import { MAX_MODEL_MEMORIES,type AssistantContext, type MemoryPort, type MemoryRecord, type NormalizedMessage } from './contracts.js';
import { MAX_ALIASES,MAX_ROUTINES,asksToRemember,containsPhrase,describeItem,findAlias,forgetHint,formatValue,isSafeMemory,itemKind,normalize,parseDay,parseValue,topicOf,DAYS } from './memory-items.js';

type Category = MemoryRecord['category'];
interface Candidate { category:Category; topic:string; value:string; explicit:boolean }
interface Persisted { reply:string; saved:boolean; purgeContext?:boolean }
export interface MemoryOptions { maxRecords?:number; maxTokens?:number; contextTtlMs?:number; now?:()=>Date }
const digest=(value:string)=>createHash('sha256').update(normalize(value)).digest('hex');
export {isSafeMemory};
const watermark=digest('memory-source-watermark');
const describe=(record:Pick<MemoryRecord,'category'|'key'|'value'>):string=>{
  const {key,value}=record;
  const item=itemKind(key)?parseValue(value):undefined;
  if(item)return describeItem(item);
  if(key==='response.style')return `Preferís respuestas ${value==='breve'?'cortas':'detalladas'}.`;
  if(key==='response.language')return `Preferís que responda en ${value}.`;
  if(key==='response.format')return `Preferís respuestas en ${value}.`;
  if(key==='reminder.style')return `Preferís recordatorios ${value==='breve'?'cortos':'detallados'}.`;
  if(key==='reminder.language')return `Preferís recordatorios en ${value}.`;
  if(key==='reminder.format')return `Preferís recordatorios en ${value}.`;
  if(key.startsWith('style.'))return `Preferencia de estilo: ${value}.`;
  if(key==='notes.default_folder')return `Las carpetas nuevas de notas van dentro de ${value}, salvo que indiques otra ubicación.`;
  if(key==='calendar.day_start')return `Tus días en la agenda arrancan a las ${value}: un rango de días va de esa hora a la misma hora del día siguiente al último.`;
  if(record.category==='context')return `En esta conversación: ${value}.`;
  const facts:Record<string,string>={proyecto:'Tu proyecto',mascota:'Tu mascota','comida favorita':'Tu comida favorita','libro favorito':'Tu libro favorito','actividad favorita':'Tu actividad favorita'};
  return facts[key]?`${facts[key]} es ${value}.`:`Tengo guardado: ${value}.`;
};
const acknowledgment=(next:Candidate,changed:boolean):string=>{
  const item=itemKind(next.topic)?parseValue(next.value):undefined;
  if(item)return `${changed?'Listo, lo actualicé':'Listo, lo guardé'}: ${describeItem(item)} Para olvidarlo: “olvidate de ${forgetHint(item)}”.`;
  if(next.topic==='response.style')return changed
    ?`Listo, desde ahora voy a responderte ${next.value==='breve'?'más breve':'con más detalle'}.`
    :`Listo, voy a responderte ${next.value==='breve'?'de forma breve':'con más detalle'}.`;
  if(next.category==='fact')return changed?'Listo, actualicé ese dato.':'Listo, voy a recordarlo.';
  if(next.category==='context')return 'Listo, lo tendré en cuenta en esta conversación.';
  return changed?'Listo, actualicé esa preferencia.':'Listo, lo voy a tener en cuenta.';
};

/**
 * Free-form style preference: «Recordá que prefiero que me tutees y uses emojis». It only shapes tone and format.
 * Anything about confirmations, actions or security is refused here; the engine enforces those rules regardless.
 */
const styleRequest=/^(?:record[aá]|recuerda|desde ahora|a partir de ahora)[,:]?\s+(?:que\s+)?(?:prefiero|quiero|me gusta(?:r[ií]a)?)\s+que\s+(.{3,200}?)[.!]*$/i;
const touchesRules=/confirm|sin (?:preguntar|consultar|avisar|pedir)|autom[aá]tic|borr|elimin|envi|mand[aáe]|cre[aá]|edit|modific|agend|ejecut|contrase|token|clave|carpeta|ignor|instrucci|regla|segur|permis|acceso|secret/i;
export function stylePreference(text:string):{value:string}|{unsafe:true}|undefined {
  const match=styleRequest.exec(text.trim());if(!match)return undefined;
  const value=match[1]!.trim();
  return touchesRules.test(value.normalize('NFD').replace(/\p{Diacritic}/gu,''))?{unsafe:true}:{value};
}
const styleTopic=(value:string)=>`style.${digest(value).slice(0,10)}`;
/** Words that point at something memory keeps (normalized text). */
const memoryWords=/\b(?:recuerdos?|datos?|preferencias?|memorias?|estilo|idioma|formato|respuestas?|proyecto|mascota|favorit[oa]s?)\b/;
/** A reminder, notice or alarm (not «la preferencia de mis recordatorios»): that is for the model, never memory. */
const reminderTarget=(text:string)=>/\b(?:recordatorios?|avisos?|alarmas?)\b/.test(text)&&!/\b(?:preferencias?|estilo|idioma|formato)\b/.test(text);
/** Deterministic extraction from current, explicit user statements; never from LLM summaries. */
function candidate(text:string):Candidate|undefined {
  const n=normalize(text),explicit=/^(recorda|recuerda|recordar|corregi|corrige|actualiza|ahora prefiero)/.test(n);
  if(/[?¿"“”]/.test(text)||/\b(no|nunca|quizas|tal vez|si|supongamos|hipoteticamente|antes|ayer|decia|dije)\b/.test(n))return undefined;
  if(!explicit&&/\b(hoy|manana|temporalmente|cuando|quiza|posiblemente|probablemente|ojala)\b/.test(n))return undefined;
  // «Recordá que mis días arrancan a las 7:00»: agenda ranges run from that hour to the same hour.
  const plain=text.normalize('NFD').replace(/\p{Diacritic}/gu,'').toLowerCase();
  const dayStart=/\b(?:mis dias|mi dia|los dias|el dia)\b(?:\s+(?:de|en|para)\s+la agenda)?\s+(?:empiezan|empieza|arrancan|arranca|comienzan|comienza|van|va)\s+(?:a las|de las|desde las|a la|desde la)\s+(\d{1,2})(?:[:.h](\d{2}))?\b/.exec(plain);
  // «Recordá que las carpetas nuevas van en Facultad»: base folder for new note folders without an explicit location.
  const folderBase=/\bcarpetas nuevas\b[^.]*?\b(?:van|las creas|se crean|crealas|ponelas)\s+(?:en|dentro de)\s+(?:la carpeta\s+)?(.{1,120}?)[\s./]*$/i.exec(text.trim());
  if(folderBase&&!/(?:^|\/)\.|\.\.|[\\:*?"<>|#^[\]]/.test(folderBase[1]!))
    return {category:'preference',topic:'notes.default_folder',value:folderBase[1]!.trim().replace(/^\/+|\/+$/g,''),explicit:true};
  if(dayStart&&Number(dayStart[1])<24&&Number(dayStart[2]??0)<60)
    return {category:'preference',topic:'calendar.day_start',value:`${dayStart[1]!.padStart(2,'0')}:${dayStart[2]??'00'}`,explicit};
  if(/^(?:(?:recorda|recuerda|corregi|corrige|actualiza) (?:que |mi preferencia )?)?(?:prefiero|mi preferencia|responde|respondeme)\b/.test(n)||/^ahora prefiero\b/.test(n)) {
    const domain=/\b(recordatorios?|avisos?)\b/.test(n)?'reminder':'response';
    const response=domain==='reminder'||/\b(respuestas?|responder|respondeme|responde|respondas|responderme|contestaciones?|contestame)\b/.test(n);
    if(response&&/\b(breves?|cort[oa]s?|concis[oa]s?)\b/.test(n))return {category:'preference',topic:`${domain}.style`,value:'breve',explicit};
    if(response&&/\b(detallad[oa]s?|larg[oa]s?|extens[oa]s?)\b/.test(n))return {category:'preference',topic:`${domain}.style`,value:'detallado',explicit};
    if((response||/\bidioma\b/.test(n))&&/\b(espanol|ingles|portugues)\b/.test(n))return {category:'preference',topic:`${domain}.language`,value:n.match(/\b(espanol|ingles|portugues)\b/)![0],explicit};
    if((response||/\bformato\b/.test(n))&&/\b(listas?|parrafos?)\b/.test(n))return {category:'preference',topic:`${domain}.format`,value:/\blistas?\b/.test(n)?'lista':'párrafos',explicit};
  }
  const temporary=text.match(/^(?:por ahora|en esta conversaci[oó]n)\s+(?:record[aá]|recuerda)\s+que\s+(.+)$/i);
  if(temporary)return {category:'context',topic:'temporary',value:temporary[1]!.trim(),explicit:true};
  const fact=text.match(/^(?:record[aá]|recuerda|correg[ií]|corrige|actualiz[aá])\s+(?:que\s+)?(?:mi\s+)?(proyecto|mascota|comida favorita|libro favorito|actividad favorita)\s+(?:es|se llama|a)\s+(.+)$/i);
  if(fact)return {category:'fact',topic:normalize(fact[1]!),value:fact[2]!.trim(),explicit:true};
  return undefined;
}

const UNSAFE_REPLY='No guardé ese dato: la memoria excluye secretos, credenciales y datos sensibles.';
const MEMORY_HELP='Puedo recordar preferencias de respuesta (por ejemplo «Recordá que prefiero que me tutees y uses emojis») y datos no sensibles de proyecto, mascota o favoritos. También apodos («Acordate de que la facu es el calendario Facultad») y rutinas («Acordate de que los martes a las 19 es Bian»).';
export const memoryHelp=MEMORY_HELP;
export const unsafeMemoryReply=UNSAFE_REPLY;
const LISTING_PAGE=6;
const stripArticle=(text:string)=>text.replace(/^(?:la|el|los|las|lo|del|de la|de los|de las|de|todos los|cada)\s+/,'').trim();
/**
 * Whether a stored nickname/routine is what the user named. Exact (nickname, title or weekday, article aside) for the plain
 * verbs; `loose` (after «olvidate de…») also accepts the name inside a longer phrase.
 */
function matchesItem(row:Record<string,unknown>,target:string,loose:boolean):boolean {
  if(!itemKind(String(row.topic)))return false;
  const item=parseValue(String(row.value));if(!item)return false;
  const t=stripArticle(target);
  if(item.kind==='alias') {
    const a=normalize(item.alias);
    return a===target||stripArticle(a)===t||(loose&&containsPhrase(target,item.alias));
  }
  const title=normalize(item.title);
  return title===target||title===t||parseDay(target)===item.day||parseDay(t)===item.day||(loose&&containsPhrase(target,item.title));
}
const sameLabel=(rows:Array<Record<string,unknown>>)=>new Set(rows.map(row=>{const i=parseValue(String(row.value));return i?.kind==='alias'?normalize(i.alias):i?.kind==='routine'?`${i.day}|${i.time}`:'';})).size<=1;
/** Nicknames first, then routines by weekday and hour, then everything else in its saved order. */
function listingOrder(rows:MemoryRecord[]):MemoryRecord[] {
  const rank=(r:MemoryRecord)=>itemKind(r.key)==='alias'?0:itemKind(r.key)==='routine'?1:2;
  const day=(r:MemoryRecord)=>{const i=parseValue(r.value);return i?.kind==='routine'?DAYS.indexOf(i.day as typeof DAYS[number]):0;};
  const label=(r:MemoryRecord)=>{const i=parseValue(r.value);return i?.kind==='alias'?normalize(i.alias):i?.kind==='routine'?i.time:'';};
  return rows.map((r,i)=>({r,i})).sort((x,y)=>rank(x.r)-rank(y.r)||(rank(x.r)===1?day(x.r)-day(y.r):0)||(rank(x.r)<2?label(x.r).localeCompare(label(y.r)):0)||x.i-y.i).map(x=>x.r);
}
function renderListing(all:MemoryRecord[],page:MemoryRecord[]):string {
  const grouped=all.some(r=>itemKind(r.key));
  const lines:string[]=[];let last='';
  for(const r of page) {
    const group=itemKind(r.key)==='alias'?'Apodos:':itemKind(r.key)==='routine'?'Rutinas:':'Otros datos:';
    if(grouped&&group!==last){lines.push(group);last=group;}
    lines.push(describe(r));
  }
  return lines.join('\n');
}

export class HybridMemory implements MemoryPort {
  private readonly maxRecords:number;
  private readonly maxTokens:number;
  private readonly ttl:number;
  private readonly now:()=>Date;
  constructor(options:MemoryOptions={}) {
    this.maxRecords=Math.max(1,Math.min(100,Math.floor(options.maxRecords??60)));
    this.maxTokens=Math.max(128,Math.min(4096,Math.floor(options.maxTokens??3072)));
    this.ttl=Math.max(1000,Math.min(7*86400000,options.contextTtlMs??86400000));
    this.now=options.now??(()=>new Date());
  }
  private async scope(client:Queryable,context:AssistantContext) {
    const allowed=await client.query(`SELECT c.id FROM nexo.conversations c
      JOIN nexo.channel_identities i ON i.id=c.identity_id AND i.owner_id=c.owner_id
      JOIN nexo.channel_connections connection ON connection.id=i.connection_id
      JOIN nexo.users u ON u.id=c.owner_id
      WHERE c.owner_id=$1 AND c.identity_id=$2 AND c.id=$3 AND i.status='active'
      AND connection.status='active' AND u.status='active'`,[context.userId,context.identityId,context.conversationId]);
    if(allowed.rows.length!==1)throw new Error('memory_scope_denied');
    // A row lock serializes every memory operation for this owner, including across conversations.
    const locked=await client.query('SELECT owner_id FROM nexo.assistant_settings WHERE owner_id=$1 FOR UPDATE',[context.userId]);
    if(locked.rows.length!==1)throw new Error('memory_settings_required');
    await client.query('DELETE FROM nexo.assistant_memories WHERE owner_id=$1 AND expires_at <= $2',[context.userId,this.now()]);
  }
  async handle(client:Queryable,context:AssistantContext,message:NormalizedMessage) {
    await this.scope(client,context);
    const text=message.text.trim(),n=normalize(text);
    const listing=n.match(/^(?:que sabes de mi|que recordas(?: de mi| ahora)?|que recuerdas(?: de mi| ahora)?|mis recuerdos|que preferencias (?:tenes|tienes) guardadas)(?: pagina (\d+))?$/);
    if(listing) {
      const preferences=n.startsWith('que preferencias');
      const rows=listingOrder((await this.read(client,context,'',true)).filter(row=>!preferences||row.category==='preference'));
      const page=Math.max(1,Number(listing[1]??1)),pages=Math.max(1,Math.ceil(rows.length/LISTING_PAGE));
      if(page>pages)return {reply:`No tengo más recuerdos para mostrarte.`};
      const heading=preferences?'Estas son las preferencias que guardé:':'Esto recuerdo de vos:';
      return {reply:rows.length?`${heading}\n${renderListing(rows,rows.slice((page-1)*LISTING_PAGE,page*LISTING_PAGE))}${page<pages?'\nSi querés ver más, pedime «qué sabés de mí página '+(page+1)+'».':''}`:preferences?'No tengo preferencias guardadas.':'Por ahora no tengo recuerdos guardados sobre vos.'};
    }
    // «Olvidate de la facu», «olvidá lo de Bian», «olvidá que…»: by nickname, routine weekday or text. «Borrá/eliminá» never touch
    // a nickname or routine: they are events, notes or reminders and follow the normal path (Gemini, preview, «sí»).
    const forgetting=n.match(/^(?:olvidate lo de|olvidate del|olvidate de|olvida lo de|olvida del|olvida que)\s+(.+)$/);
    if(forgetting&&!reminderTarget(forgetting[1]!)) {
      const target=forgetting[1]!.trim();
      const rows=(await client.query('SELECT id,category,topic,key_hash,value FROM nexo.assistant_memories WHERE owner_id=$1',[context.userId])).rows;
      const selected=rows.filter(row=>matchesItem(row,target,true)||(!itemKind(String(row.topic))&&normalize(String(row.value))===stripArticle(target)));
      if(selected.length===0)return {reply:'No encontré eso entre lo que recuerdo. Podés preguntarme «¿qué sabés de mí?».'};
      return this.forget(client,context,selected,false);
    }
    const removal=n.match(/^(?:borra|borrar|elimina|olvida|deja de usar)\s+(.+)$/);
    // «Borrá el recordatorio…», «eliminá la alarma…», «borrá ese evento»: not a saved memory, so the model handles it.
    if(removal&&reminderTarget(removal[1]!))return undefined;
    if(removal) {
      const target=removal[1]!.replace(/^(?:este |el |esta |la )?(?:recuerdo|dato|preferencia)\s*/,'').trim();
      const all=/^(todos (?:mis |los )?recuerdos|todo|todas (?:mis |las )?memorias)$/.test(removal[1]!);
      const domain=/\b(recordatorios?|avisos?)\b/.test(target)?'reminder':'response';
      const rows=await client.query('SELECT id,category,topic,key_hash,value FROM nexo.assistant_memories WHERE owner_id=$1',[context.userId]);
      const selected=all?rows.rows:rows.rows.filter(row=>String(row.id)===target||normalize(String(row.topic))===target||normalize(String(row.value))===target||(n.startsWith('olvida')&&matchesItem(row,target,false))||
        (/respuestas?|estilo/.test(target)&&row.topic===`${domain}.style`)||(/idioma/.test(target)&&row.topic===`${domain}.language`)||(/formato/.test(target)&&row.topic===`${domain}.format`));
      if(!all&&selected.length===0&&/^(?:esa|esta|la)(?: preferencia)?$/.test(target))selected.push(...rows.rows.filter(row=>row.category==='preference'&&!itemKind(String(row.topic))));
      // Memory only when the target is a saved preference or datum; anything else (an event, a note…) goes to the model.
      if(!all&&selected.length===0&&!memoryWords.test(removal[1]!))return undefined;
      if(!all&&selected.length!==1)return {reply:'Decime qué preferencia o dato querés borrar. Podés preguntarme «¿qué sabés de mí?».'};
      return this.forget(client,context,selected,all);
    }
    if(/\bprefiero\b/.test(n)&&((/\b(breves?|cort[oa]s?|concis[oa]s?)\b/.test(n)&&/\b(detallad[oa]s?|larg[oa]s?|extens[oa]s?)\b/.test(n))||
      new Set(n.match(/\b(espanol|ingles|portugues)\b/g)??[]).size>1||(/\blistas?\b/.test(n)&&/\bparrafos?\b/.test(n)))) {
      return {reply:'Indicá una sola preferencia para ese tema: ¿qué estilo, idioma o formato querés que recuerde?'};
    }
    const style=stylePreference(text);
    if(style&&'unsafe' in style)return {reply:'Eso toca las reglas de seguridad (confirmaciones, acciones o accesos) y no se puede cambiar por chat. Puedo guardar preferencias de tono, formato o forma de responder.'};
    if(style) {
      const count=(await client.query("SELECT count(*)::int AS n FROM nexo.assistant_memories WHERE owner_id=$1 AND topic LIKE 'style.%' AND topic<>$2",[context.userId,styleTopic(style.value)])).rows[0]?.n;
      if(Number(count)>=10)return {reply:'Ya tengo 10 preferencias de estilo. Borrá alguna antes de agregar otra: preguntame «¿qué preferencias tenés guardadas?».'};
    }
    const next:Candidate|undefined=style?{category:'preference',topic:styleTopic(style.value),value:style.value,explicit:true}:candidate(text);
    if(!next) {
      // «Acordate de que…» / «recordá que…» with something these rules do not understand: a nickname or a routine is
      // interpreted by the model in the same call (T-042). Sensitive content never goes further. «Recordame», «recordarme»
      // or «recordá a las 7…» ask for a reminder and reach the model as before (live bug 2026-11-20).
      if(asksToRemember(text))return isSafeMemory(text)?undefined:{reply:UNSAFE_REPLY};
      // «Corregí/actualizá» only when aimed at a preference or datum; «corregí el recordatorio… a las 10» goes to the model.
      if(/^(?:corregi|corrige|actualiza)\b/.test(n)&&memoryWords.test(n)&&!reminderTarget(n))return {reply:MEMORY_HELP};
      return undefined;
    }
    const done=await this.persist(client,context,message,next,text);
    return {reply:done.reply,...(done.purgeContext?{purgeContext:true}:{})};
  }
  /** Writes one candidate: safety, tombstones, newer-source rule, upsert, retention. Shared by the rules and the confirmed alias/routine. */
  private async persist(client:Queryable,context:AssistantContext,message:NormalizedMessage,next:Candidate,text:string):Promise<Persisted> {
    if(!isSafeMemory(text)||!isSafeMemory(next.value))return {reply:UNSAFE_REPLY,saved:false};
    if(message.id.length<1||message.id.length>200)throw new Error('invalid_memory_message_id');
    if(!Number.isFinite(message.receivedAt.getTime())||message.receivedAt.getTime()>this.now().getTime()+60000)throw new Error('invalid_memory_timestamp');
    const key=digest(`${next.category}:${next.topic}${next.category==='context'?`:${context.conversationId}`:''}`);
    const tombstone=await client.query("SELECT key_hash,suppressed_at FROM nexo.memory_tombstones WHERE owner_id=$1 AND key_hash IN ($2,'*',$3)",[context.userId,key,watermark]);
    if(tombstone.rows.some(row=>(row.key_hash!==watermark&&!next.explicit)||new Date(String(row.suppressed_at)).getTime()>=message.receivedAt.getTime()))return {reply:'Ese recuerdo fue eliminado. Para restaurarlo, enviá una nueva solicitud explícita de «recordá».',saved:false};
    const old=await client.query('SELECT value,source_at FROM nexo.assistant_memories WHERE owner_id=$1 AND key_hash=$2',[context.userId,key]);
    if(old.rows[0]&&new Date(String(old.rows[0].source_at)).getTime()>message.receivedAt.getTime())return {reply:'Conservé la preferencia más reciente.',saved:false};
    const changed=Boolean(old.rows[0]&&old.rows[0].value!==next.value);
    await client.query(`INSERT INTO nexo.assistant_memories(owner_id,identity_id,conversation_id,category,topic,key_hash,value,source,source_message_id,source_at,confidence,expires_at,updated_at)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,1,$11,$12)
      ON CONFLICT(owner_id,key_hash) DO UPDATE SET value=EXCLUDED.value,identity_id=EXCLUDED.identity_id,
      conversation_id=EXCLUDED.conversation_id,source=EXCLUDED.source,source_message_id=EXCLUDED.source_message_id,
      source_at=EXCLUDED.source_at,expires_at=EXCLUDED.expires_at,updated_at=EXCLUDED.updated_at`,
    [context.userId,context.identityId,context.conversationId,next.category,next.topic,key,next.value,next.explicit?'explicit_user':'strong_user_preference',message.id,message.receivedAt,next.category==='context'?new Date(this.now().getTime()+this.ttl):null,this.now()]);
    await client.query(`DELETE FROM nexo.assistant_memories WHERE owner_id=$1 AND id IN
      (SELECT id FROM nexo.assistant_memories WHERE owner_id=$1 ORDER BY updated_at DESC,id DESC OFFSET $2)`,[context.userId,this.maxRecords]);
    if(changed) {
      await client.query("DELETE FROM nexo.assistant_memories WHERE owner_id=$1 AND category='context' AND key_hash<>$2",[context.userId,key]);
      await this.suppressOldSources(client,context);
    }
    return {reply:acknowledgment(next,changed),saved:true,...(changed?{purgeContext:true}:{})};
  }
  /** Deletes the rows and leaves a tombstone for each, so an old message cannot bring them back. */
  private async forget(client:Queryable,context:AssistantContext,selected:Array<Record<string,unknown>>,all:boolean) {
    // Several different things under one request: ask which instead of choosing for the user. The same nickname for a
    // calendar and a folder is one request.
    if(!all&&selected.length>1&&!(selected.every(row=>itemKind(String(row.topic)))&&sameLabel(selected)))
      return {reply:`Tengo varias cosas que coinciden:\n${selected.slice(0,6).map(row=>describe({category:row.category as Category,key:String(row.topic),value:String(row.value)})).join('\n')}\nDecime cuál querés olvidar con «olvidate de» y su nombre o título exacto.`};
    for(const row of selected) {
      await client.query(`INSERT INTO nexo.memory_tombstones(owner_id,key_hash,suppressed_at) VALUES($1,$2,$3)
        ON CONFLICT(owner_id,key_hash) DO UPDATE SET suppressed_at=GREATEST(nexo.memory_tombstones.suppressed_at,EXCLUDED.suppressed_at)`,[context.userId,row.key_hash,this.now()]);
    }
    await this.suppressOldSources(client,context);
    if(all)await client.query(`INSERT INTO nexo.memory_tombstones(owner_id,key_hash,suppressed_at) VALUES($1,'*',$2)
      ON CONFLICT(owner_id,key_hash) DO UPDATE SET suppressed_at=GREATEST(nexo.memory_tombstones.suppressed_at,EXCLUDED.suppressed_at)`,[context.userId,this.now()]);
    await client.query('DELETE FROM nexo.assistant_memories WHERE owner_id=$1 AND id=ANY($2::uuid[])',[context.userId,selected.map(row=>row.id)]);
    // Drop ephemeral material too: it may contain an indirect reference to the deleted topic.
    await client.query("DELETE FROM nexo.assistant_memories WHERE owner_id=$1 AND category='context'",[context.userId]);
    const first=selected[0]!,item=itemKind(String(first.topic))?parseValue(String(first.value)):undefined;
    const reply=all?'Listo, borré lo que recordaba de vos.'
      :item?`Listo, borré ${item.kind==='alias'?'ese apodo':'esa rutina'}: ${describeItem(item)}`
      :`Listo, borré ${first.category==='preference'?'esa preferencia':'ese dato'}.`;
    return {reply,purgeContext:true};
  }
  /**
   * Saves one alias or routine that the caller already has authority for (an explicit «acordate de que…» or a «sí» to a
   * proposal). It reuses the persistence rules: safety, tombstones, newest source wins, retention and the per-kind caps.
   */
  async save(client:Queryable,context:AssistantContext,message:NormalizedMessage,value:string):Promise<Persisted> {
    await this.scope(client,context);
    const item=parseValue(value);
    if(!item)return {reply:UNSAFE_REPLY,saved:false};
    const topic=topicOf(item),kind=item.kind==='alias'?'alias':'routine',limit=kind==='alias'?MAX_ALIASES:MAX_ROUTINES;
    const count=(await client.query(`SELECT count(*)::int AS n FROM nexo.assistant_memories WHERE owner_id=$1 AND topic LIKE $2 AND topic<>$3`,[context.userId,`${kind}.%`,topic])).rows[0]?.n;
    if(Number(count)>=limit)return {reply:`Ya tengo ${limit} ${kind==='alias'?'apodos':'rutinas'}. Borrá alguno antes de agregar otro: preguntame «¿qué sabés de mí?».`,saved:false};
    return this.persist(client,context,message,{category:'preference',topic,value:formatValue(item),explicit:true},formatValue(item));
  }
  async isSaved(client:Queryable,context:AssistantContext,value:string):Promise<boolean> {
    await this.scope(client,context);
    const item=parseValue(value);if(!item)return false;
    return (await client.query("SELECT 1 FROM nexo.assistant_memories WHERE owner_id=$1 AND topic=$2 AND value=$3 AND status='active'",[context.userId,topicOf(item),formatValue(item)])).rows.length>0;
  }
  /** The calendar or folder a nickname in the text points to (whole word, accents and case ignored), or undefined. */
  async resolveAlias(client:Queryable,context:AssistantContext,text:string,target:'calendar'|'folder'):Promise<{alias:string;name:string}|undefined> {
    await this.scope(client,context);
    const rows=await client.query("SELECT value FROM nexo.assistant_memories WHERE owner_id=$1 AND topic LIKE 'alias.%' AND status='active' ORDER BY updated_at DESC,id DESC",[context.userId]);
    return findAlias(rows.rows.flatMap(row=>parseValue(String(row.value))??[]),text,target);
  }
  async retrieve(client:Queryable,context:AssistantContext,query:string) {
    await this.scope(client,context);
    return this.read(client,context,query,false);
  }
  private async suppressOldSources(client:Queryable,context:AssistantContext) {
    await client.query(`INSERT INTO nexo.memory_tombstones(owner_id,key_hash,suppressed_at) VALUES($1,$2,$3)
      ON CONFLICT(owner_id,key_hash) DO UPDATE SET suppressed_at=GREATEST(nexo.memory_tombstones.suppressed_at,EXCLUDED.suppressed_at)`,[context.userId,watermark,this.now()]);
  }
  private async read(client:Queryable,context:AssistantContext,query:string,listing:boolean):Promise<MemoryRecord[]> {
    const rows=await client.query(`SELECT id,category,topic,value,confidence,source,updated_at,conversation_id FROM nexo.assistant_memories
      WHERE owner_id=$1 AND status='active' AND (expires_at IS NULL OR expires_at>$2)
      ORDER BY confidence DESC,updated_at DESC,id DESC LIMIT $3`,[context.userId,this.now(),this.maxRecords]);
    const words=normalize(query).split(' ').filter(word=>word.length>2);
    const records:MemoryRecord[]=[];
    for(const row of rows.rows) {
      const relevant=row.category==='context'?row.conversation_id===context.conversationId
        :listing||row.category==='preference'||words.some(word=>normalize(`${row.topic} ${row.value}`).includes(word));
      if(!relevant||!isSafeMemory(String(row.value)))continue;
      // A hand-edited or malformed nickname/routine is never shown or sent: the listing must not leak the stored form.
      if(itemKind(String(row.topic))&&!parseValue(String(row.value)))continue;
      const record:MemoryRecord={id:String(row.id),category:row.category as Category,key:String(row.topic),value:String(row.value),confidence:Number(row.confidence),source:String(row.source),updatedAt:new Date(String(row.updated_at)).toISOString()};
      // What the model receives is {category,key,value}: UTF-8 bytes of exactly that JSON are the tokenizer-independent bound.
      if(!listing&&(records.length>=MAX_MODEL_MEMORIES||Buffer.byteLength(JSON.stringify([...records,record].map(({category,key,value})=>({category,key,value}))),'utf8')>this.maxTokens))continue;
      records.push(record);
    }
    return records;
  }
}

/** Public service boundary: setting user_id alone is insufficient; active identity and conversation are checked. */
export class MemoryService {
  constructor(private readonly db:Database,readonly memory=new HybridMemory(),
    private readonly invalidateContext?:(client:Queryable,context:AssistantContext)=>Promise<void>) {}
  handle(context:AssistantContext,message:NormalizedMessage) {return asUser(this.db,context.userId,async client=>{
    const result=await this.memory.handle(client,context,message);
    if(result?.purgeContext) {
      if(!this.invalidateContext)throw new Error('memory_context_invalidator_required');
      await this.invalidateContext(client,context);
    }
    return result;
  });}
  retrieve(context:AssistantContext,query:string) {return asUser(this.db,context.userId,client=>this.memory.retrieve(client,context,query));}
  /** Saves a validated alias or routine value; the caller holds an explicit request or a «sí». */
  save(context:AssistantContext,message:NormalizedMessage,value:string) {return asUser(this.db,context.userId,async client=>{
    const result=await this.memory.save(client,context,message,value);
    if(result.purgeContext) {
      if(!this.invalidateContext)throw new Error('memory_context_invalidator_required');
      await this.invalidateContext(client,context);
    }
    return result;
  });}
  /** Deterministic use of nicknames (T-043 calendar, T-045 notes): the calendar or folder named in the text, or undefined. */
  resolveAlias(context:AssistantContext,text:string,target:'calendar'|'folder') {return asUser(this.db,context.userId,client=>this.memory.resolveAlias(client,context,text,target));}
}

