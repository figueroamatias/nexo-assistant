import { createHash,randomUUID } from 'node:crypto';
import { asUser,type Database,type Queryable } from '../providers/database.js';
import { reserveUsage } from '../services/usage.js';
import { fitQuestion,normalizeNotesLine,plainLinks,startsNewRequest } from './outbound.js';
import { MAX_MODEL_MEMORIES,type ActionDraft,type ActionPort,type AgendaIntent,type AgendaKind,type AgendaPeriod,type AssistantContext,type AssistantPort,type Interpretation,type LlmInput,type LlmPort,type MemoryPort,type MemoryProposal,type NormalizedMessage,type NotesAnswerPort,type MailAnswerPort } from './contracts.js';
import { asksToRemember,briefItem,formatValue,parseValue,validateProposal,type Destinations,type MemoryItem,type Rejection } from './memory-items.js';
import { memoryHelp,unsafeMemoryReply } from './memory.js';
import { draftSchema,interpretationSchema } from './gemini.js';
import { CREATE_MAX_EVENTS,calendarFields,createItems,examTimeQuestion,needsExamTime,validateCalendarDraft,validCalendarDate } from '../calendar/drafts.js';
import { CalendarError,calendarMessage } from '../calendar/http.js';
import { asksAboutMail,travelQuestion,travelNoteSearch } from './outbound.js';
import { composeMailReply } from './mail-answer.js';
import { storedLine } from '../gmail/present.js';
import { openMailNumber,refOfLine } from '../gmail/open-number.js';
import { gmailAccountNamed,type GmailService } from '../gmail/service.js';
import { NotesError } from '../notes/github.js';
import { formatHits,shownPath,type NoteSearch,type NotesService } from '../notes/service.js';
import { chunkEvents,cityZone,dayHeading,ddmm,eventFields,itemLine,normalizeDays,parseDays,timedEvents,type ItineraryDay,type TimedEvent } from '../notes/itinerary.js';
import { ReminderError,reminderMessages,type RemindersService } from '../reminders/service.js';
import { BudgetError,budgetMessages,describeMetaStatus,metaStatus,type MetaBudgetActions } from '../services/meta-budget.js';
import { humanBefore,localContext,localDay,localIso,localWhen,nextDay,shiftDay,zonedInstant } from '../automations/time.js';
import { ref as calendarRef } from '../calendar/service.js';
import { minutes } from '../calendar/drafts.js';
import { eventKindEvidence,agendaDeclinedReply,agendaKeywords,asksToDeleteEvents,deleteNotAgendaReply,AGENDA_MAX_DAYS,capRange,checkWrittenDates,composeAgenda,confirmationQuestion,hasExamKind,kindEvidence,legacyExamKinds,mentionsNotes,validDayStart,parseProposal,periodToRange,proposalMarker,proposalRange,rangeDays,rangeFirstLast,type AgendaRange } from './agenda.js';
import { decodeModelStrings } from './entities.js';

// Email bodies are shown once and never persisted or replayed to the model (DECISIONES 2026-10-31).
const emailBodyMarker='[Contenido de correo mostrado; no se conserva]';
const unknownResult='La operación quedó en verificación: no puedo asegurar el resultado y no voy a repetirla automáticamente.';
const notesMessages:Record<string,string>={city_missing:'No encontré la carpeta de esa ciudad en tus notas y no creo carpetas desde acá. No guardé nada. Decime la ciudad como figura en tus notas.',ambiguous_city:'Hay más de una carpeta posible para esa ciudad. No guardé nada. Decime cuál:',itinerary_date:'Una de las fechas del itinerario no existe en el calendario. No guardé nada; revisala y mandámelo de nuevo.',itinerary_size:'El itinerario no entra: son hasta 20 días y 20 actividades por día. Mandámelo en partes. No guardé nada.',not_connected:'Tus notas todavía no están conectadas a Nexo.',reconnect:'El acceso de GitHub a tus notas venció o fue revocado. Hay que reconectar el repositorio.',permission:'GitHub rechazó el permiso sobre el repositorio de notas.',missing:'No encontré una nota con ese nombre. Si acabás de crearla en Obsidian, esperá a que se sincronice; si no, pedime que la busque.',folder_missing:'La carpeta ya no existe en GitHub y no la creo sin que lo confirmes. Pedímelo de nuevo y te muestro la propuesta con la carpeta nueva.',folder_exists:'Esa carpeta ya existe en tus notas.',exists:'Ya existe una nota con ese nombre en esa carpeta. Elegí otro título o pedime que la edite.',stale:'La nota cambió en GitHub desde la vista previa. No la sobrescribí: consultala de nuevo y decidí si preparo otra propuesta.',conflict:'La propuesta ya fue procesada o la conexión cambió. No la repetiré automáticamente.',invalid:'La ruta o los datos de la nota son inválidos. Usá una ruta dentro del vault, sin carpetas ocultas.',rename:'No renombro notas: cambiar el nombre rompe enlaces. Hacelo vos en Obsidian, que actualiza los enlaces.',ambiguous:'Hay varias notas con ese nombre. Decime en qué carpeta está.',too_large:'El repositorio de notas es demasiado grande para consultarlo completo.',rate_limit:'GitHub limitó las consultas. Probá más tarde.',ambiguous_folder:'Hay varias carpetas con ese nombre. Decime en cuál va, con su ruta completa:',too_deep:'Una carpeta nueva puede tener hasta 3 niveles nuevos y 6 de profundidad en total. Decime una ruta más corta o creala por partes. No hice ningún cambio.',branch_moved:'Tus notas cambiaron en GitHub mientras preparaba el guardado. No escribí nada: pedímelo de nuevo y te muestro la propuesta actualizada.'};
const providerMessage=(error:CalendarError,gmail=false)=>error instanceof ReminderError?reminderMessages[error.code]??'No pude completar el recordatorio. No repetiré el cambio automáticamente.':error instanceof BudgetError?budgetMessages[error.code]??'No pude cambiar el límite. No hice ningún cambio.':error instanceof NotesError?(notesMessages[error.code]??'No pude verificar el resultado en GitHub. No repetiré la escritura automáticamente.')+(error.options.length?'\n'+error.options.map(option=>`- ${option}`).join('\n'):''):gmail?({not_connected:'Conectá la cuenta Gmail indicada antes de continuar.',reconnect:'La autorización de Gmail caducó. Volvé a conectar la cuenta.',permission:'Gmail rechazó el permiso o la cuenta. Revisá la autorización.',conflict:'La propuesta o el envío ya fue procesado. No lo repetiré automáticamente.',invalid:'Los datos de Gmail son inválidos. Revisá cuenta, destinatario y asunto.'} as Record<string,string>)[error.code]??'No pude verificar el resultado de Gmail. No repetiré el envío automáticamente.':calendarMessage(error);
const unavailableActions:ActionPort={async execute(){throw new Error('action_provider_unavailable');}};
const allowed:Record<ActionDraft['type'],string[]>={
  'calendar.create':calendarFields.filter(f=>f!=='eventId'),'calendar.create_many':[],'calendar.update':calendarFields,'calendar.delete':['eventId'],'calendar.delete_many':['title','start','end','timezone'],
  'gmail.send':['to','subject','body','replyToMessageId'],'notes.create':['folder','title','body'],'notes.update':['noteId','body','mode'],'notes.folder':['folder'],'notes.itinerary':[],
  'reminder.create':['title','due','before','hasTime'],'reminder.update':['reminderId','title','due','before','hasTime'],'reminder.cancel':['reminderId'],'budget.update':['limit','warn','price'],'memory.save':['value'],'itinerary.offer':[],
};
const required:Record<ActionDraft['type'],string[]>={
  'calendar.create':['title','start','end'],'calendar.create_many':[],'calendar.update':['eventId'],'calendar.delete':['eventId'],'calendar.delete_many':['title','end'],
  'gmail.send':['to','subject','body'],'notes.create':['title','body'],'notes.update':['noteId','body'],'notes.folder':['folder'],'notes.itinerary':[],
  'reminder.create':['title','due'],'reminder.update':['reminderId'],'reminder.cancel':['reminderId'],'budget.update':[],'memory.save':[],'itinerary.offer':[],
};
const actionLabels:Record<ActionDraft['type'],string>={
  'calendar.create':'crear un evento en Google Calendar','calendar.create_many':'crear varios eventos en Google Calendar','calendar.update':'modificar un evento de Google Calendar','calendar.delete':'eliminar un evento de Google Calendar','calendar.delete_many':'eliminar varios eventos de Google Calendar',
  'gmail.send':'enviar un correo desde Gmail','notes.create':'crear una nota en Obsidian','notes.update':'modificar una nota de Obsidian','notes.folder':'crear una carpeta en Obsidian','notes.itinerary':'cargar un itinerario en Obsidian',
  'reminder.create':'programar un recordatorio por WhatsApp','reminder.update':'modificar un recordatorio','reminder.cancel':'cancelar un recordatorio','budget.update':'cambiar el límite mensual de Meta','memory.save':'guardar un apodo o una rutina en tu memoria','itinerary.offer':'agendar las actividades del itinerario en Calendar',
};
const rejectionReply:Record<Rejection,string>={
  destino:'No guardé el apodo: no encontré ese calendario ni esa carpeta. Decime el nombre exacto del calendario o de la carpeta.',
  inseguro:unsafeMemoryReply,cita:memoryHelp,de:memoryHelp,valor:memoryHelp,dia:memoryHelp,hora:memoryHelp,
};
const memoryQuestion=(item:MemoryItem)=>`¿Lo recuerdo para la próxima? ${briefItem(item)}\nRespondé «sí» para guardarlo; cualquier otra cosa lo descarta.`;
export const alarmNote='Te aviso por WhatsApp; no suena como alarma del celular.';
/**
 * The request is to set an alarm or be woken up («poné una alarma…», «alarma en 20 minutos», «despertame a las 8»),
 * not a reminder whose title mentions an alarm («recordame revisar la alarma de la casa a las 8»).
 */
export function asksAlarm(text:string):boolean {
  const n=text.normalize('NFD').replace(/\p{M}/gu,'').toLowerCase();
  return /\b(?:pone|poneme|ponme|pon|programa|programame|activa|activame|configura|configurame)\s+(?:una\s+|la\s+|mi\s+)?alarma\b/.test(n)
    ||/(?:^|[.,;!¡¿]\s*|\buna\s+)alarma\s+(?:en|para|a\s+las?|dentro\s+de)\b/.test(n)
    ||/\bdespert(?:ame|arme)\b/.test(n);
}
const plainText=(text:string)=>text.normalize('NFD').replace(/\p{M}/gu,'').toLowerCase();

const restrictedKinds=['final','parcial','entrega','cursada'];
/**
 * Calendar kind (T-043 on the T-041 engine): a restricted kind (final, parcial, entrega, cursada) survives only when Gemini's
 * literal quote validates against THIS message (eventKindEvidence); otherwise it is «otro» and the
 * preview says so. A correction that repeats the kind already validated (_categoryApplied) is not asked for evidence again.
 */
export function validateCalendarKind(fields:Record<string,string>,text:string):Record<string,string> {
  const result={...fields},kind=result.kind;
  if(kind===undefined)return result;
  if(result._categoryApplied!==undefined&&kind===result._categoryApplied){delete result.kindEvidence;return result;}
  if(restrictedKinds.includes(kind)) {
    const word=eventKindEvidence(text,kind as AgendaKind,result.kindEvidence);
    if(word){result.kindEvidence??=word;delete result._kindDenied;}
    else {result.kind='otro';result._kindDenied=kind;delete result.kindEvidence;}
  } else delete result._kindDenied;
  return result;
}
/** A final or exam day without an hour stays in «day» until the user gives an hour or says «todo el día». */
export function resolveExamDay(fields:Record<string,string>,text:string):Record<string,string> {
  if(fields.day===undefined)return fields;
  const result={...fields};
  if(result.start&&result.end&&result.allDay!=='true'&&!/^\d{4}-\d{2}-\d{2}$/.test(result.start)){delete result.day;return result;}
  if(result.allDay==='true'||/todo el dia/.test(plainText(text))) {
    result.start=result.day!;result.end=nextDay(result.day!);result.allDay='true';delete result.day;
  }
  return result;
}
const dayNames:Record<string,string>={lu:'lunes',ma:'martes',mi:'miércoles',ju:'jueves',vi:'viernes',sa:'sábado',do:'domingo'};
/** The user asks to move, change, add to or cancel an existing reminder. */
export function changesReminder(text:string):boolean {
  return /\b(?:pasa(?:lo|la)?|move(?:lo|la)?|cambia(?:lo|la)?|corregi(?:lo|la)?|actualiza(?:lo|la)?|cancela(?:lo|la)?|borra(?:lo|la)?|elimina(?:lo|la)?|posterga(?:lo|la)?|adelanta(?:lo|la)?|corre(?:lo|la)?|modifica(?:lo|la)?|agrega(?:le)?|suma(?:le)?|saca(?:le)?|quita(?:le)?)\b/.test(plainText(text));
}
const eventFollowUpNote='events trae los eventos de la agenda de hoy ±7 días (eventId, title, when). El usuario pidió borrar o cambiar uno: devolvé calendar.delete o calendar.update con su eventId, o clarify si no queda claro cuál.';
const followUpNote='Ya tenés todos los recordatorios activos en reminders. El usuario pidió cambiar o cancelar uno: devolvé reminder.update o reminder.cancel con su reminderId, o clarify si no queda claro cuál. No pidas reminder.list.';
/**
 * The request names a time of day («a las 19», «19 hs», «8am», «en 20 minutos», «a la noche», «al mediodía»).
 * Backup only: the model says it explicitly with hasTime.
 */
export function mentionsTime(text:string):boolean {
  const n=plainText(text);
  return /\b\d{1,2}\s*(?::\d{2}|\.\d{2}|h\b|hs\b|horas?\b|am\b|pm\b)/.test(n)
    ||/\b(?:a|para|desde|hasta|tipo|como|antes\s+de|despues\s+de)\s+las?\s+(?:\d{1,2}|una|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez|once|doce)\b(?!\s+(?:entregas?|cosas|tareas|veces|notas|materias))/.test(n)
    ||/\b(?:en|dentro\s+de)\s+(?:\d+|un[ao]?|media|dos|tres|cuatro|cinco|diez|quince|veinte|treinta|cuarenta)\s+(?:minutos?|min|horas?|hs?)\b/.test(n)
    ||/\b(?:a|de|por|esta|en)\s+la\s+(?:manana|tarde|noche|madrugada)\b/.test(n)||/\besta\s+(?:manana|tarde|noche)\b/.test(n)||/\b(?:mediodia|medianoche)\b/.test(n);
}
/**
 * Reminder fields before preparing: a date without a time is the day at 09:00 (the model says so with hasTime="false";
 * if it does not say, the request text is the backup), and a generic alarm title gets the hour («Alarma de las 7»).
 */
export function reminderFields(fields:Record<string,string>,text:string,timezone:string,dueThisTurn=true):Record<string,string> {
  const {hasTime,...rest}=fields;const out:Record<string,string>={...rest};
  // Only a due given in this turn is judged: a correction that does not touch the date keeps the confirmed hour.
  if(dueThisTurn&&out.due&&/^\d{4}-\d{2}-\d{2}T/.test(out.due)&&(hasTime==='false'||(hasTime===undefined&&!mentionsTime(text))))out.due=out.due.slice(0,10);
  // A generated «Alarma de las H» follows the hour when it changes («mejor a las 8»).
  const generated=/^alarma de las \d{1,2}(?::\d{2})?$/.test(plainText(out.title??'').trim());
  if(out.title&&out.due&&/T/.test(out.due)&&(generated||asksAlarm(text)&&/^(?:alarma|despertador|despertar(?:me)?|alarma para despertar(?:me)?)$/.test(plainText(out.title).trim()))) {
    const at=new Date(out.due);
    if(Number.isFinite(at.getTime())) {
      const p=Object.fromEntries(new Intl.DateTimeFormat('en-GB',{timeZone:timezone,hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).formatToParts(at).map(x=>[x.type,x.value]));
      out.title=`Alarma de las ${Number(p.hour)}${p.minute==='00'?'':`:${p.minute}`}`;
    }
  }
  return out;
}
const fieldLabels:Record<string,string>={
  title:'Título',start:'Inicio',end:'Fin',eventId:'Identificador del evento',kind:'Tipo',calendar:'Calendario',color:'Color',day:'Día',
  timezone:'Zona horaria',allDay:'Día completo',priority:'Prioridad',reminders:'Alarmas de Google (minutos antes)',agentReminders:'Avisos del agente por WhatsApp',_summary:'Actual',due:'Fecha',before:'Avisos',reminderId:'Recordatorio',_schedule:'Se programa para',_alarm:'Aclaración',
  limit:'Límite mensual (USD)',warn:'Aviso al llegar a (USD)',price:'Tarifa por mensaje pago (USD)',_current:'Valores actuales',_increase:'⚠️ Aumento del límite',
  to:'Destinatario',subject:'Asunto',body:'Contenido',noteId:'Nota',folder:'Carpeta',_newFolder:'⚠️ Carpeta nueva (se crea solo si confirmás)',_levels:'Niveles nuevos',mode:'Modo (agregar al final o reemplazar el cuerpo)',
};
interface Pending {id:string;draft:ActionDraft;version:number;idempotency_key:string;expires_at:Date|string}
interface Options {
  reminders?:RemindersService;budget?:MetaBudgetActions;
  memory?:MemoryPort;/** Names of the configured calendars (never IDs): where a nickname may point. */calendarNames?:readonly string[];gmail?:GmailService;notes?:NotesService;notesAnswer?:NotesAnswerPort;mailAnswer?:MailAnswerPort;now?:()=>Date;pendingTtlMs?:number;contextTtlMs?:number;llmBudgetTokens?:number;
  authorize?:(context:AssistantContext,message:NormalizedMessage)=>Promise<boolean>;
  /** Structured diagnostics (codes and field names only; never message text or field values). */
  log?:(entry:Record<string,unknown>)=>void;
}
const notesInputBytes=48*1024,mailNotesBytes=24*1024,maxAnswerChars=3800,answerMore='\n(Sigue: pedime la parte que falta, por ejemplo «solo los de enero»)';
/** A reply over 3800 characters is cut at the last whole line, never mid-item, and says how to ask for the rest. */
/** Paths for the history line: whole paths only (a cut path would read as a missing note in a follow-up). */
const storedPaths=(paths:string[])=>{let out='';for(const path of paths){const next=out?`${out}; ${path}`:path;if(next.length>600)break;out=next;}return out||'sin resultados';};
export function clipAnswer(text:string):string {
  if(text.length<=maxAnswerChars)return text;
  const room=maxAnswerChars-answerMore.length;
  const cut=text.lastIndexOf('\n',room);
  return `${(cut>0?text.slice(0,cut):text.slice(0,room)).trimEnd()}${answerMore}`;
}
interface NotesAnswerWork {claim:string;question:string;timezone:string;found:NoteSearch;fallback:string;stored:string;style:string[];missing?:string[]}
interface MailAnswerWork {claim:string;question:string;timezone:string;items:import('../gmail/present.js').MailItem[];fallback:string;stored:string;style:string[];notes:Array<{path:string;text:string;truncated:boolean}>}
type Work={reply:string}|{action:Pending}|{claim:string;input:LlmInput}|{answer:NotesAnswerWork}|{mailAnswer:MailAnswerWork};
const budgetKey=(id:string)=>`llm:${createHash('sha256').update(id).digest('hex')}`;
// A user can accidentally paste a credential outside a memory command. Do not persist it,
// forward it to inference, or let a generated draft smuggle it into an external action.
const containsCredential=(text:string)=>/(?:contrase(?:ñ|n)a|password|passwd|api[_ -]?key|access[_ -]?token|secret|clave privada|token)\s*(?::|=|\bes\b)\s*\S{3,}|\bBearer\s+\S{8,}|\bsk-[a-zA-Z0-9_-]{8,}|-----BEGIN [A-Z ]*PRIVATE KEY-----|\beyJ[a-zA-Z0-9_-]{8,}\.[a-zA-Z0-9_-]+\.[a-zA-Z0-9_-]+/i.test(text);
const containsSensitiveStatement=(text:string)=>/\b(?:mi diagnostico|mi enfermedad|mi medicacion|mi orientacion sexual|mi religion|mi afiliacion politica|mi numero de (?:tarjeta|cuenta)|mi (?:dni|cuit|cuil|iban|cbu)|soy (?:diabetico|portador de|seropositivo))\b/i.test(text.normalize('NFD').replace(/\p{M}/gu,''));
const validDateTime=(value:string)=>{
  const parts=/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,3})?)?(?:Z|[+-](\d{2}):(\d{2}))$/.exec(value);
  if(!parts||!Number.isFinite(Date.parse(value)))return false;
  const date=new Date(`${parts[1]}-${parts[2]}-${parts[3]}T00:00:00Z`);
  return date.toISOString().slice(0,10)===value.slice(0,10)&&Number(parts[4])<24&&Number(parts[5])<60&&Number(parts[6]??0)<60&&Number(parts[7]??0)<=14&&Number(parts[8]??0)<60;
};
/** Run only inside the authorized owner's transaction; also injectable into standalone MemoryService. */
export async function purgeConversationContext(client:Queryable,ctx:AssistantContext,now=new Date()):Promise<void> {
  await client.query(`UPDATE nexo.assistant_turns SET input_text=NULL,reply_text=NULL,status='complete' WHERE owner_id=$1`,[ctx.userId]);
  await client.query(`UPDATE nexo.assistant_operations SET draft='{}',status=CASE WHEN status='pending' THEN 'cancelled' ELSE status END,updated_at=$2 WHERE owner_id=$1`,[ctx.userId,now]);
}

/** All entrypoints accept only a scope resolved by the backend, never a model-provided owner. */
export const llmRateLimitedReply='Gemini llegó a su límite gratuito por ahora. No ejecuté ninguna acción; probá de nuevo en unos minutos.';
export class ConversationEngine implements AssistantPort {
  private now:()=>Date;
  private log:(entry:Record<string,unknown>)=>void;
  constructor(private db:Database,private llm:LlmPort,private actions:ActionPort=unavailableActions,private options:Options={}) {
    this.now=options.now??(()=>new Date());
    this.log=options.log??(()=>{});
    for(const value of [options.pendingTtlMs??900000,options.contextTtlMs??86400000,options.llmBudgetTokens??32768])
      if(!Number.isSafeInteger(value)||value<=0)throw new Error('invalid_conversation_configuration');
  }
  private async authorize(client:Queryable,ctx:AssistantContext,message:NormalizedMessage) {
    // Match MemoryPort's owner-first lock order. One logical agent per owner, never a global lock.
    await client.query('SELECT owner_id FROM nexo.assistant_settings WHERE owner_id=$1 FOR UPDATE',[ctx.userId]);
    const scope=await client.query(`SELECT c.id FROM nexo.conversations c
      JOIN nexo.channel_identities i ON i.owner_id=c.owner_id AND i.id=c.identity_id
      JOIN nexo.channel_connections n ON n.id=i.connection_id
      WHERE c.owner_id=$1 AND c.id=$2 AND c.identity_id=$3 AND i.status='active' AND n.status='active'
      FOR UPDATE OF c`,[ctx.userId,ctx.conversationId,ctx.identityId]);
    if(scope.rows.length!==1)throw new Error('conversation_unauthorized');
    if(ctx.job) {
      const job=await client.query(`SELECT j.id FROM nexo.jobs j JOIN nexo.incoming_events e ON e.owner_id=j.owner_id AND e.id=j.event_id
        WHERE j.owner_id=$1 AND j.id=$2 AND j.lease_token=$3 AND j.status='running' AND j.lease_until>now()
          AND e.id::text=$4 AND e.conversation_id=$5 AND e.identity_id=$6`,
      [ctx.userId,ctx.job.id,ctx.job.leaseToken,message.id,ctx.conversationId,ctx.identityId]);
      if(job.rows.length!==1)throw new Error('assistant_lease_lost');
    }
    if(this.options.authorize&&!await this.options.authorize(ctx,message))throw new Error('assistant_lease_lost');
  }
  private async pending(client:Queryable,ctx:AssistantContext):Promise<Pending|undefined> {
    await client.query(`UPDATE nexo.assistant_operations SET status='expired',updated_at=$3
      WHERE owner_id=$1 AND conversation_id=$2 AND status='pending' AND expires_at<=$3`,[ctx.userId,ctx.conversationId,this.now()]);
    return (await client.query(`SELECT id,draft,version,idempotency_key,expires_at FROM nexo.assistant_operations
      WHERE owner_id=$1 AND conversation_id=$2 AND status='pending' FOR UPDATE`,[ctx.userId,ctx.conversationId])).rows[0] as unknown as Pending|undefined;
  }
  private async complete(client:Queryable,ctx:AssistantContext,message:NormalizedMessage,reply:string,keepHistory=true,stored?:string) {
    const bounded=plainLinks(reply).slice(0,4000);
    await client.query(`UPDATE nexo.assistant_turns SET status='complete',reply_text=$3,input_text=CASE WHEN $4 THEN input_text ELSE NULL END
      WHERE owner_id=$1 AND message_id=$2`,[ctx.userId,message.id,stored??bounded,keepHistory]);
    return {reply:bounded};
  }
  /** Everyday approvals («perfecto», «ok»). They confirm only while a proposal is pending; otherwise they are ordinary chat. */
  private softConfirm(text:string):boolean {
    const normalized=text.trim().toLocaleLowerCase('es').normalize('NFD').replace(/\p{M}/gu,'').replace(/[.!¡¿?,]+/g,' ').replace(/\s+/g,' ').trim();
    return /^(?:(?:si|dale|ok|okay|listo|bueno)\s+)?(?:perfecto|de acuerdo|hacelo|confirmado|ok|okay|esta bien|todo bien|si dale|dale si|si confirmo|si por favor|si porfa|si hacelo|guardalo|anotalo|agregalo)$/.test(normalized);
  }
  private deterministic(text:string):Interpretation|undefined {
    const normalized=text.trim().toLocaleLowerCase('es').replace(/[.!¡¿?]+$/g,'').trim();
    if(/^(sí|si|confirmo|confirmar|confirmá|confirmar operación|dale|adelante|ok,? confirmo)$/.test(normalized))return {kind:'confirm'};
    const explicit=/^confirmar ([0-9a-f-]{36}) v([1-9][0-9]*)$/i.exec(normalized);
    if(explicit)return {kind:'confirm',operationId:explicit[1],version:Number(explicit[2])};
    if(/^(no|cancelá|cancela|cancelar|cancelalo|cancelalo por favor|no, cancelá)$/.test(normalized))return {kind:'cancel'};
    const correction=/^(?:cambiá|cambia|cambiar|corregí|corregir) (?:la |el )?(hora|título|titulo|asunto|destinatario|contenido|inicio|fin|carpeta|modo|nota)(?: a| por|:)?\s+(.+)$/i.exec(text.trim());
    if(correction) {
      const key:Record<string,string>={hora:'start','título':'title',titulo:'title',asunto:'subject',destinatario:'to',contenido:'body',inicio:'start',fin:'end',carpeta:'folder',modo:'mode',nota:'noteId'};
      const field=key[correction[1]!.toLowerCase()]!;let value=correction[2]!.trim();
      if(field==='mode')value=value.toLocaleLowerCase('es').replace(/[.!]+$/,'');
      if((field==='start'||field==='end')&&!validDateTime(value))return undefined;
      return {kind:'correct',fields:{[field]:value}};
    }
  }
  private validateDraft(value:ActionDraft):ActionDraft {
    const parsed=draftSchema.parse(value);
    // Renaming changes links in other notes: it stays a manual Obsidian action.
    if(parsed.type==='notes.update'&&'title' in parsed.fields)throw new NotesError('rename');
    const extra=Object.keys(parsed.fields).filter(key=>!allowed[parsed.type].includes(key));
    if(extra.length) {
      // Field names only, never values (diagnosis of «El borrador contiene datos inválidos», live test 2026-11-21).
      this.log({code:'draft_fields_rejected',type:parsed.type,fields:extra.map(key=>key.slice(0,40)).slice(0,12)});
      // Deleting or changing an existing event only uses its own fields: extra ones (title, timezone…) are dropped, and
      // the preview shows the real event read from Calendar by eventId, never what the model sent.
      if(parsed.type!=='calendar.delete'&&parsed.type!=='calendar.update')throw new Error('invalid_action_field');
      parsed.fields=Object.fromEntries(Object.entries(parsed.fields).filter(([key])=>allowed[parsed.type].includes(key)));
    }
    if(Object.values(parsed.fields).some(value=>containsCredential(value)||containsSensitiveStatement(value)))throw new Error('invalid_action_field');
    if(parsed.type.startsWith('calendar.'))validateCalendarDraft(parsed);
    if(parsed.type==='gmail.send'&&(parsed.fields.to&&(!/^[^\s@<>,;\r\n]+@[^\s@<>,;\r\n]+\.[^\s@<>,;\r\n]+$/.test(parsed.fields.to))||parsed.fields.subject&&/[\r\n]/.test(parsed.fields.subject)))throw new Error('invalid_action_field');
    return parsed;
  }
  private missing(draft:ActionDraft):string|undefined {
    if(draft.type==='budget.update'&&!['limit','warn','price'].some(k=>draft.fields[k]?.trim()))return '¿Qué querés cambiar: el límite, el aviso o la tarifa?';
    const labels:Record<string,string>={due:'¿Para cuándo es? Indicá la fecha (y la hora si importa).',reminderId:'¿Qué recordatorio? Pedime la lista de recordatorios.',title:'¿Cuál es el título?',start:'¿Cuándo empieza? Indicá fecha, hora y zona horaria.',end:'¿Cuándo termina? Indicá fecha, hora y zona horaria.',eventId:'¿Qué evento? Pedime la agenda de ese día y decime cuál.',to:'¿A qué dirección de correo lo enviarías?',subject:'¿Cuál es el asunto?',body:'¿Cuál es el contenido?',noteId:'¿Qué nota? Indicá la ruta dentro del vault.',folder:'¿Cómo se llama la carpeta?'};
    if(draft.type==='calendar.create'&&needsExamTime(draft.fields)&&(draft.fields.day||draft.fields.start))return examTimeQuestion;
    if(draft.type==='calendar.create_many') {
      // One question for the whole list: every event missing something, by number and title.
      let items:Array<Record<string,string>>;
      try {items=createItems(draft.fields._items);} catch {return 'Decime de nuevo los eventos para armar la propuesta.';}
      const gaps=items.map((fields,i)=>{
        const one=this.missing({type:'calendar.create',fields});
        return one?`${i+1}. ${fields.title??'Sin título'}: ${one===examTimeQuestion?'¿a qué hora es? (o «todo el día»)':one.charAt(0).toLowerCase()+one.slice(1)}`:undefined;
      }).filter(Boolean);
      return gaps.length?`Antes de crearlos me falta:\n${gaps.join('\n')}`:undefined;
    }
    if(draft.type==='calendar.delete_many') {
      if(!draft.fields.title?.trim())return '¿Qué eventos querés borrar? Decime el título.';
      if(!draft.fields.end?.trim())return '¿Hasta cuándo querés borrarlos? Decime la fecha límite (por ejemplo «hasta el 14/12»).';
      if(!draft.fields._events)return 'Decime de nuevo el título y la fecha límite para que te muestre qué eventos borraría.';
      return undefined;
    }
    const key=required[draft.type].find(key=>!draft.fields[key]?.trim());
    if(key)return labels[key];
    for(const field of ['start','end'])if(draft.fields[field]&&!(draft.fields.allDay==='true'?validCalendarDate(draft.fields[field]!):validDateTime(draft.fields[field]!)))return labels[field];
    if(draft.fields.start&&draft.fields.end&&Date.parse(draft.fields.end)<=Date.parse(draft.fields.start))return '¿Cuándo termina? Debe ser después del inicio.';
    if(draft.fields.to&&!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(draft.fields.to))return labels.to;
    if(draft.type==='calendar.update'&&!Object.keys(draft.fields).some(k=>['title','start','end','priority','reminders','agentReminders'].includes(k)))return '¿Qué dato querés cambiar?';
    if(draft.type==='reminder.update'&&!Object.keys(draft.fields).some(k=>['title','due','before'].includes(k)))return '¿Qué querés cambiar del recordatorio?';
    if(draft.type==='notes.update'&&draft.fields.mode&&!['agregar','reemplazar'].includes(draft.fields.mode))return '¿Querés agregar al final o reemplazar el cuerpo de la nota?';
    return undefined;
  }
  private async preview(client:Queryable,ctx:AssistantContext,pending:Pending) {
    const settings=(await client.query('SELECT timezone FROM nexo.assistant_settings WHERE owner_id=$1',[ctx.userId])).rows[0];
    const timezone=String(settings?.timezone??'UTC');
    const dateFormatter=new Intl.DateTimeFormat('es-AR',{timeZone:timezone,day:'2-digit',month:'2-digit',year:'numeric',hour:'2-digit',minute:'2-digit',hourCycle:'h23'});
    // Internal references (reminderId) stay in the stored draft and history, never in the preview text.
    if(pending.draft.type==='calendar.delete_many') {
      const f=pending.draft.fields,n=Number(f._count??0),day=(v:string)=>v.split('-').reverse().slice(0,2).join('/');
      const range=f.start?`del ${day(f.start)} al ${day(f.end??'')}`:`hasta el ${day(f.end??'')}`;
      const question=this.missing(pending.draft);
      if(question)return `Preparé una propuesta para ${actionLabels['calendar.delete_many']}: «${f.title??''}».\n${question}`;
      const series=f._recurring==='true'?'De las series se borran solo estas ocurrencias, no la serie completa.\n':'';
      return `Preparé una propuesta para eliminar ${n} evento${n===1?'':'s'} «${f.title}» ${range}${f.start?'':' (desde ahora)'}:\n${f._list}\n${series}Solo borro estos eventos. ¿Lo confirmás? Podés decir «sí», cambiar algo o cancelar.`;
    }
    if(pending.draft.type==='notes.itinerary')return this.itineraryPreview(pending.draft.fields);
    if(pending.draft.type==='calendar.create_many') {
      const items=createItems(pending.draft.fields._items);
      const lines=items.map((f,i)=>{
        // An event with its own zone (an itinerary activity, T-057) is shown in that zone's local time.
        const own=f.timezone&&f.timezone!==timezone?f.timezone:undefined;
        const dateOf=own?new Intl.DateTimeFormat('es-AR',{timeZone:own,day:'2-digit',month:'2-digit',year:'numeric',hour:'2-digit',minute:'2-digit',hourCycle:'h23'}):dateFormatter;
        const at=f.allDay==='true'&&f.start?`${f.start.split('-').reverse().join('/')}, todo el día`:f.start&&validDateTime(f.start)?`${dateOf.format(new Date(f.start))}${f.end&&validDateTime(f.end)?` a ${new Intl.DateTimeFormat('es-AR',{timeZone:own??timezone,hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).format(new Date(f.end))}`:''}${own?` (hora local, ${own})`:''}`:f.day?`${f.day.split('-').reverse().join('/')}, sin hora`:'sin fecha';
        const extra=[f.agentReminders?`aviso ${humanBefore(minutes(f.agentReminders))}`:'',f.reminders?`alarma ${humanBefore(minutes(f.reminders))}`:'',f.priority?`prioridad ${f.priority}`:''].filter(Boolean).join(', ');
        return `${i+1}. ${f.title??'Sin título'} · ${at} · ${f.calendar??'Principal'}${f.color?` · ${f.color}`:''}${extra?` · ${extra}`:''}${f._kindDenied?`\n   Tipo: otro (no vi «${f._kindDenied}» en tu mensaje; decime «es un ${f._kindDenied}» si lo es)`:''}`;
      });
      return `Preparé una propuesta para crear ${items.length} eventos en Google Calendar (${timezone}):\n${lines.join('\n')}\n${this.missing(pending.draft)??'¿Los creo todos? Podés decir «sí», cambiar alguno o cancelar.'}`;
    }
    const created=pending.draft.type==='calendar.create',df=pending.draft.fields;
    const fields=Object.entries(df).filter(([key])=>!(created&&['kind','calendar','color','repeatDays','repeatUntil'].includes(key))).filter(([key])=>key!=='reminderId'&&key!=='hasTime'&&!(key==='eventId'&&pending.draft.fields._summary)).filter(([key])=>!key.startsWith('_')||['_summary','_newFolder','_levels','_schedule','_alarm','_current','_increase'].includes(key)).map(([key,value])=>{
      if(key==='_levels')return ['Niveles nuevos:',...value.split('|').map(level=>`📁 ${level}/ (nueva, con nota índice “${level.split('/').at(-1)}”)`)].join('\n');
      const humanList=(v:string)=>{try {return humanBefore(minutes(v));} catch {return v;}};
      const displayed=(key==='before'||key==='agentReminders')?humanList(value||(key==='before'?'0':'')):key==='due'&&validDateTime(value)?`${dateFormatter.format(new Date(value))} (${timezone})`:key==='due'&&/^\d{4}-\d{2}-\d{2}$/.test(value)?value.split('-').reverse().join('/'):(key==='start'||key==='end')&&validDateTime(value)?`${dateFormatter.format(new Date(value))} (${timezone})`:key==='end'&&pending.draft.fields.allDay==='true'?`${value} (fin exclusivo)`:key==='allDay'?(value==='true'?'sí':'no'):value;
      return `${fieldLabels[key]??key}: ${displayed}`;
    }).join('\n');
    const head=created&&df.title?`${df.title} · ${df.calendar??'Principal'}${df.color?` · ${df.color}`:''}\n${df._kindDenied?`Tipo: otro (no vi la palabra «${df._kindDenied}» en tu mensaje; decime «es un ${df._kindDenied}» si lo es)\n`:''}`:'';
    const clock=(value:string|undefined)=>value&&validDateTime(value)?new Intl.DateTimeFormat('es-AR',{timeZone:timezone,hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).format(new Date(value)):undefined;
    const names=(df.repeatDays??'').split(',').map(d=>dayNames[d.trim()]??d.trim());
    const repeat=created&&df.repeatDays&&df.repeatUntil?`Se repite: ${names.length>1?`${names.slice(0,-1).join(', ')} y ${names.at(-1)}`:names[0]}${clock(df.start)&&clock(df.end)?` de ${clock(df.start)} a ${clock(df.end)}`:''}, hasta el ${df.repeatUntil.split('-').reverse().slice(0,2).join('/')}${df._repeatCount?` (${df._repeatCount} clases)`:''}\n`:'';
    const series=df._series==='true'?`Se borra toda la serie${df._seriesCount?` (${df._seriesCount} clases)`:''}\n`:'';
    return `Preparé una propuesta para ${actionLabels[pending.draft.type]}:\n${head}${fields}\n${repeat}${series}${this.missing(pending.draft)??'¿Lo confirmás? Podés decir «sí», cambiar algo o cancelar.'}`;
  }
  private async zoneOf(client:Queryable,ctx:AssistantContext):Promise<string> {
    return String((await client.query('SELECT timezone FROM nexo.assistant_settings WHERE owner_id=$1',[ctx.userId])).rows[0]?.timezone??'UTC');
  }
  /**
   * A previous Gemini shape that still means an agenda read (agenda.search with loose fields, calendar.list with bounds,
   * notes.search whose q names an exam kind the user wrote). Temporary safety net: converted to the structured path and
   * logged without any text; remove once the live tests never trigger it (T-041).
   */
  private legacyAgenda(intent:Interpretation,text:string,timezone:string):{agenda:AgendaIntent;kinds:AgendaKind[]}|undefined {
    if(intent.kind!=='query')return undefined;
    const q=intent.query;
    const bounds=(f:Record<string,string>):AgendaPeriod=>{
      const s=Date.parse(f.start??''),e=Date.parse(f.end??'');
      if(!Number.isFinite(s)||!Number.isFinite(e)||e<=s)return {tipo:'sin_periodo'};
      return {tipo:'fechas',desde:localDay(new Date(s),timezone),hasta:localDay(new Date(e-1),timezone)};
    };
    let shape:string|undefined,periodo:AgendaPeriod={tipo:'sin_periodo'};
    if(q.type==='agenda.search'){shape='agenda.search';periodo=bounds(q.fields);}
    else if(q.type==='calendar.list'&&q.fields.start&&q.fields.end){shape='calendar.list';periodo=bounds(q.fields);}
    else if(q.type==='notes.search'&&legacyExamKinds(q.fields.q??'').length&&legacyExamKinds(text).length)shape='notes.search';
    if(!shape)return undefined;
    this.log({code:'agenda_legacy_shape',shape,count:1});
    const kinds=legacyExamKinds(text);
    return {agenda:{kind:'agenda',periodo,tipos:[],destino:'calendar',certeza:'alta'},kinds};
  }
  /** The structured agenda read: period to local days, validated kinds, and a deterministic question when unsure. */
  /** The user's saved `calendar.day_start` (HH:MM) or midnight; a failed read never blocks the agenda. */
  private async dayStartOf(client:Queryable,ctx:AssistantContext):Promise<string> {
    try {return validDayStart((await this.options.memory?.retrieve(client,ctx,''))?.find(m=>m.category==='preference'&&m.key==='calendar.day_start')?.value);} catch {return '00:00';}
  }
  private async agendaRead(client:Queryable,ctx:AssistantContext,message:NormalizedMessage,agenda:AgendaIntent,preKinds?:AgendaKind[]):Promise<Work> {
    const timezone=await this.zoneOf(client,ctx);
    // Kinds come only from this message's own words (a follow-up does not inherit the previous filter).
    const kinds=preKinds??kindEvidence(message.text,agenda.tipos);
    const notes=hasExamKind(kinds)||agenda.destino!=='calendar'&&mentionsNotes(message.text);
    const range=periodToRange(agenda.periodo,this.now(),timezone,await this.dayStartOf(client,ctx));
    if(!range)return this.complete(client,ctx,message,'¿Qué intervalo de fechas querés revisar en Calendar y notas? Decime desde qué día hasta cuál.');
    const propose=(proposed:AgendaRange,question:string)=>this.complete(client,ctx,message,question,true,
      proposalMarker({...rangeFirstLast(proposed),kinds,destino:agenda.destino,notes,defaulted:proposed.defaulted}));
    if(rangeDays(range)>AGENDA_MAX_DAYS) {
      const capped=capRange(range);
      return propose(capped,`Puedo buscar hasta 3 meses por vez (92 días). ¿Te muestro ${capped.label}? Decime «sí» o un intervalo más corto.`);
    }
    if(agenda.certeza==='baja'||checkWrittenDates(message.text,agenda.periodo,this.now(),timezone)!=='ok')
      return propose(range,confirmationQuestion(agenda.periodo,range));
    return this.runAgenda(client,ctx,message,range,kinds,notes,message.text,timezone);
  }
  private async lastTurn(client:Queryable,ctx:AssistantContext,message:NormalizedMessage) {
    return (await client.query(`SELECT input_text,reply_text FROM nexo.assistant_turns WHERE owner_id=$1 AND conversation_id=$2
      AND status='complete' AND expires_at>$3 AND message_id<>$4 ORDER BY sequence DESC LIMIT 1`,[ctx.userId,ctx.conversationId,this.now(),message.id])).rows[0];
  }
  /** «Sí» to a proposed agenda: the stored proposal runs with no Gemini call. Only the immediately previous turn counts. */
  private async agendaYes(client:Queryable,ctx:AssistantContext,message:NormalizedMessage):Promise<Work|undefined> {
    const last=await this.lastTurn(client,ctx,message);
    const proposal=parseProposal(last?.reply_text as string|null|undefined);
    if(!proposal)return undefined;
    const timezone=await this.zoneOf(client,ctx);
    return this.runAgenda(client,ctx,message,proposalRange(proposal,timezone,await this.dayStartOf(client,ctx)),proposal.kinds,proposal.notes,String(last?.input_text??''),timezone);
  }
  /** Calendar always; notes only for a validated exam kind or an explicit «notas». Kinds filter Calendar titles. */
  private async runAgenda(client:Queryable,ctx:AssistantContext,message:NormalizedMessage,range:AgendaRange,kinds:AgendaKind[],withNotes:boolean,sourceText:string,timezone:string):Promise<Work> {
    let calendar='Conectá tu cuenta de Google Calendar antes de consultar la agenda.',calendarStatus='not_connected';
    let found:NoteSearch|undefined,notesError:string|undefined,notesStatus='not_connected';
    try {
      if(this.actions.queryResult) {
        // Calendar shows only the kinds the user named (whole word in the title); notes keep every dated line, literal.
        const result=await this.actions.queryResult(client,ctx,{type:'calendar.list',fields:{start:range.start,end:range.end,timezone,...(kinds.length?{_titleWords:kinds.join(',')}:{})}});
        calendar=result.status==='ok'?result.text:`Calendar no disponible: ${result.text}`;calendarStatus=result.status;
      } else if(this.actions.query) {calendar='Calendar no está disponible con un estado verificable por ahora.';calendarStatus='unavailable';}
    } catch(error) {calendar=error instanceof CalendarError?providerMessage(error):'Calendar no está disponible por ahora.';calendarStatus='unavailable';}
    // T-056: an explicit range also reads the itineraries that overlap it (no keywords, no choosing a source).
    let trips:NoteSearch|undefined;
    if(!range.defaulted&&typeof this.options.notes?.findItineraries==='function') {
      try {const {first,last}=rangeFirstLast(range);const t=await this.options.notes.findItineraries(client,ctx,first,last);if(t.results.length)trips=t;} catch {trips=undefined;}
    }
    if(withNotes) {
      try {
        if(this.options.notes){found=await this.options.notes.findDates(client,ctx,agendaKeywords(sourceText));notesStatus='ok';}
        else notesError=notesMessages.not_connected;
      } catch(error) {notesError=error instanceof NotesError?notesMessages[error.code]??'Notas no disponibles por ahora.':'Notas no disponibles por ahora.';notesStatus='unavailable';}
    } else notesStatus='skipped';
    if(trips) {
      const seen=new Set((found?.results??[]).map(h=>h.path));
      found={results:[...(found?.results??[]),...trips.results.filter(h=>!seen.has(h.path))],partial:(found?.partial??false)||trips.partial,
        ...(found?.total!==undefined?{total:found.total}:{}),...(found?.omitted!==undefined?{omitted:found.omitted}:{}),...(found?.candidatesCut||trips.candidatesCut?{candidatesCut:true}:{})};
      if(!notesError)notesStatus='ok';
    }
    this.log({code:'agenda_sources',calendar:calendarStatus,notes:notesStatus,noteCount:found?.results.length??0});
    return this.complete(client,ctx,message,composeAgenda(range,calendar,found,notesError),true,`[Agenda consultada: Calendar=${calendarStatus}; notas=${notesStatus}; referencias=${found?.results.length??0}]`);
  }
  /**
   * The model's memory proposal, checked against the user's own words (this message and, for a correction, the ones it
   * corrects) and against real destinations. A rejection logs only its code. Nothing is saved here.
   */
  private async checkProposal(client:Queryable,ctx:AssistantContext,message:NormalizedMessage,proposal:MemoryProposal|undefined,asked:boolean):Promise<{item?:MemoryItem;rejected?:Rejection}> {
    if(!proposal||!this.options.memory?.save)return {};
    const texts=[message.text];
    if(!asked)texts.push(...(await client.query(`SELECT input_text FROM nexo.assistant_turns WHERE owner_id=$1 AND conversation_id=$2
      AND status='complete' AND expires_at>$3 AND input_text IS NOT NULL AND message_id<>$4 ORDER BY sequence DESC LIMIT 3`,[ctx.userId,ctx.conversationId,this.now(),message.id])).rows.map(row=>String(row.input_text)));
    const destinations:Destinations={calendars:this.options.calendarNames??['Principal'],
      folder:async path=>{try {return await this.options.notes?.folderExists(client,ctx,path);} catch {return undefined;}}};
    const result=await validateProposal(texts,proposal,destinations);
    if('rejected' in result){this.log({code:'memory_proposal_rejected',rejection:result.rejected});return {rejected:result.rejected};}
    return {item:result.item};
  }
  /** A pending `memory.save`: only a «sí» saves it (T-042). */
  private async proposeMemory(client:Queryable,ctx:AssistantContext,item:MemoryItem):Promise<void> {
    await client.query(`INSERT INTO nexo.assistant_operations(owner_id,conversation_id,draft,expires_at) VALUES($1,$2,$3,$4)`,
      [ctx.userId,ctx.conversationId,JSON.stringify({type:'memory.save',fields:{value:formatValue(item)}}),new Date(this.now().getTime()+(this.options.pendingTtlMs??900000))]);
  }
  /**
   * Offer to put the timed activities of a saved itinerary in Calendar (T-057). Nothing is created: a «sí» only shows the
   * calendar.create_many preview, which needs its own «sí». Returns the text to append to the reply.
   */
  private async offerCalendar(client:Queryable,ctx:AssistantContext,args:{ciudad:string;path:string;events:TimedEvent[];zone:string;rest?:boolean}):Promise<string> {
    const {part,rest}=chunkEvents(args.events,CREATE_MAX_EVENTS);
    const fields={ciudad:args.ciudad,timezone:args.zone,_path:args.path,_events:JSON.stringify(args.events)};
    await client.query(`INSERT INTO nexo.assistant_operations(owner_id,conversation_id,draft,expires_at) VALUES($1,$2,$3,$4)`,
      [ctx.userId,ctx.conversationId,JSON.stringify({type:'itinerary.offer',fields}),new Date(this.now().getTime()+(this.options.pendingTtlMs??900000))]);
    const n=args.events.length,plural=n===1?'actividad con hora':'actividades con hora';
    const parts=rest.length?` Son más de ${CREATE_MAX_EVENTS}: las agendo en partes (esta primera tiene ${part.length}).`:'';
    return `${args.rest?`Quedan ${n} ${plural}.`:`Tiene ${n} ${plural}.`} ¿Las agendo en Calendar (calendario Principal, hora de ${args.ciudad})?${parts} Te muestro la vista previa antes de crear nada. Respondé «sí» o «no».`;
  }
  /** The «sí» to the offer: builds the (still unconfirmed) Calendar proposal for the next part of the activities. */
  private async proposeFromOffer(client:Queryable,ctx:AssistantContext,message:NormalizedMessage,offer:Pending):Promise<Work> {
    await client.query(`UPDATE nexo.assistant_operations SET status='succeeded',updated_at=$3 WHERE owner_id=$1 AND id=$2 AND status='pending'`,[ctx.userId,offer.id,this.now()]);
    const f=offer.draft.fields;let events:TimedEvent[];
    try {
      const raw=JSON.parse(f._events??'') as unknown;
      if(!Array.isArray(raw)||!raw.length||!f.timezone)throw new Error('invalid');
      events=raw.map(e=>{const o=e as Record<string,unknown>;
        if(typeof o?.fecha!=='string'||typeof o.hora!=='string'||typeof o.texto!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(o.fecha)||!/^\d{2}:\d{2}$/.test(o.hora))throw new Error('invalid');
        return {fecha:o.fecha,hora:o.hora,texto:o.texto,...(typeof o.fin==='string'&&/^\d{2}:\d{2}$/.test(o.fin)?{fin:o.fin}:{})};});
    } catch {return this.complete(client,ctx,message,'No pude armar la propuesta de Calendar con esos datos. No agendé nada.');}
    const zone=f.timezone!;
    const {part,rest}=chunkEvents(events,CREATE_MAX_EVENTS);
    const items:Array<Record<string,string>>=[];let generation:string|undefined;
    try {
      for(const e of part) {
        const prepared=await this.actions.prepare!(client,ctx,{type:'calendar.create',fields:eventFields(e,zone,f._path??'')});
        if(generation!==undefined&&prepared.fields._generation!==generation)throw new CalendarError('conflict');
        generation=prepared.fields._generation;items.push(prepared.fields);
      }
    } catch(error) {
      if(!(error instanceof CalendarError))throw error;
      return this.complete(client,ctx,message,`No preparé la propuesta de Calendar. ${providerMessage(error)}`);
    }
    const restFields:Record<string,string>=rest.length?{_rest:JSON.stringify({ciudad:f.ciudad,timezone:zone,_path:f._path,_events:JSON.stringify(rest)})}:{};
    const draft:ActionDraft=items.length===1
      ?{type:'calendar.create',fields:items[0]!}
      :{type:'calendar.create_many',fields:{timezone:zone,_generation:generation??'',_items:JSON.stringify(items),...restFields}};
    validateCalendarDraft(draft);
    const created=(await client.query(`INSERT INTO nexo.assistant_operations(owner_id,conversation_id,draft,expires_at)
      VALUES($1,$2,$3,$4) RETURNING id,draft,version,idempotency_key,expires_at`,[ctx.userId,ctx.conversationId,JSON.stringify(draft),new Date(this.now().getTime()+(this.options.pendingTtlMs??900000))])).rows[0] as unknown as Pending;
    const text=await this.preview(client,ctx,created);
    if(text.length>3500) {
      await client.query(`UPDATE nexo.assistant_operations SET status='cancelled',updated_at=$3 WHERE owner_id=$1 AND id=$2`,[ctx.userId,created.id,this.now()]);
      return this.complete(client,ctx,message,'La propuesta de Calendar no entra en un mensaje. No agendé nada; pedime las actividades de menos días.');
    }
    return this.complete(client,ctx,message,text);
  }
  /** Preview of a city itinerary (T-055): the note, what changes, every day with its items, and the warnings. */
  private itineraryPreview(f:Record<string,string>):string {
    const {days}=parseDays(f._items);
    const list=(v:string|undefined)=>(v?v.split(','):[]).map(d=>ddmm(d)).join(', ');
    const state=f._new==='true'?'nueva'
      :`actualiza: cambian ${list(f._changed)||'ningún día'}${f._created?` (nuevos: ${list(f._created)})`:''}; se conservan ${list(f._kept)||'ninguno'}${f._removed?`; se quitan ${list(f._removed)}`:''}`;
    const lines=days.flatMap((d:ItineraryDay)=>[dayHeading(d).slice(3),...d.items.map(itemLine),'']);
    const warnings=(()=>{try {return JSON.parse(f._warnings??'[]') as string[];} catch {return [];}})();
    return `Preparé una propuesta para ${actionLabels['notes.itinerary']} de ${f.ciudad}${f.modo==='reemplazar'?' (reemplaza todos los días del itinerario)':''}.\nNota: ${shownPath(f._path??'')} (${state})\n\n${lines.join('\n').trimEnd()}${warnings.length?`\n\nAvisos:\n${warnings.map(w=>`- ${w}`).join('\n')}`:''}\n\n¿Lo confirmás? Podés decir «sí», cambiar algo o cancelar.`;
  }
  /**
   * «Itinerario de Berlín: 04/01 …» (T-055): the model structures the days, the backend validates them and builds the
   * proposal (city folder from the vault, merge with the existing note). One preview and one «sí»; a new itinerary for a
   * pending one is a change that replaces it as a new version. Nothing is written here.
   */
  private async proposeItinerary(client:Queryable,ctx:AssistantContext,message:NormalizedMessage,intent:Extract<Interpretation,{kind:'itinerario'}>,pending:Pending|undefined):Promise<Work> {
    if(!this.options.notes)throw new NotesError('not_connected');
    // The user's text is data: it is checked like any other field and written literally, never executed.
    if(intent.dias.some(d=>[d.titulo??'',...d.items.map(i=>i.texto)].some(t=>containsCredential(t)||containsSensitiveStatement(t))))throw new Error('invalid_action_field');
    const sameItinerary=pending?.draft.type==='notes.itinerary';
    // Replacing the whole itinerary is only done when the user says so (or already said so in the proposal being changed).
    // «reemplazá el 30/12» replaces that day only (agregar); the whole itinerary needs «todo», «entero» or «completo» (live test 23/12).
    const said=plainText(message.text);
    const replace=intent.modo==='reemplazar'&&((/\b(?:reemplaz|sustitu)/.test(said)&&/\b(?:tod[oa]s?|enter[oa]|complet[oa])\b/.test(said))||(sameItinerary&&pending!.draft.fields.modo==='reemplazar'));
    const normalized=normalizeDays(intent.dias);
    let draft:ActionDraft={type:'notes.itinerary',fields:{ciudad:intent.ciudad.trim().slice(0,60),modo:replace?'reemplazar':'agregar',_items:JSON.stringify(normalized.days),_warnings:JSON.stringify(normalized.warnings)}};
    draft=await this.options.notes.prepare(client,ctx,draft);
    const expires=new Date(this.now().getTime()+(this.options.pendingTtlMs??900000));
    const drop=async(id:string)=>client.query(`UPDATE nexo.assistant_operations SET status='cancelled',updated_at=$3 WHERE owner_id=$1 AND id=$2 AND status='pending'`,[ctx.userId,id,this.now()]);
    const tooLong='El itinerario no entra en un mensaje de WhatsApp. Mandámelo en partes (por ejemplo de a 3 o 4 días) y te muestro cada propuesta. No guardé nada.';
    if(sameItinerary) {
      const text=this.itineraryPreview(draft.fields);
      if(text.length>3500){await drop(pending!.id);return this.complete(client,ctx,message,tooLong);}
      await client.query(`UPDATE nexo.assistant_operations SET draft=$3,version=version+1,updated_at=$4,expires_at=$5
        WHERE owner_id=$1 AND id=$2 AND status='pending'`,[ctx.userId,pending!.id,JSON.stringify(draft),this.now(),expires]);
      return this.complete(client,ctx,message,text);
    }
    const text=this.itineraryPreview(draft.fields);
    if(text.length>3500){if(pending)await drop(pending.id);return this.complete(client,ctx,message,tooLong);}
    if(pending)await client.query(`UPDATE nexo.assistant_operations SET status='cancelled',updated_at=$3 WHERE owner_id=$1 AND id=$2`,[ctx.userId,pending.id,this.now()]);
    await client.query(`INSERT INTO nexo.assistant_operations(owner_id,conversation_id,draft,expires_at) VALUES($1,$2,$3,$4)`,[ctx.userId,ctx.conversationId,JSON.stringify(draft),expires]);
    return this.complete(client,ctx,message,text);
  }
  /**
   * «Agendá estos N eventos» (T-051): each event is validated and prepared exactly like a single calendar.create (fields,
   * kind evidence from this message, exam day, calendar and color), then all of them become ONE pending calendar.create_many
   * with one preview and one «sí». A new list for a pending one (a change) replaces it as a new version of the same proposal.
   */
  private async proposeMany(client:Queryable,ctx:AssistantContext,message:NormalizedMessage,drafts:ActionDraft[],pending:Pending|undefined):Promise<Work> {
    if(drafts.some(d=>d.type!=='calendar.create'))return this.complete(client,ctx,message,'Puedo preparar varios eventos de Calendar juntos; las demás acciones, de a una. Decime cuál hacemos primero.');
    if(!this.actions.prepare)return this.complete(client,ctx,message,'Conectá tu cuenta de Google Calendar antes de continuar.');
    const timezone=await this.zoneOf(client,ctx);
    // A kind already validated for the same event in the previous list survives a change made with other words.
    const previous=pending?.draft.type==='calendar.create_many'?(()=>{try {return createItems(pending.draft.fields._items);} catch {return [];}})():[];
    const same=(a:string|undefined,b:string|undefined)=>!!a&&!!b&&plainText(a).trim()===plainText(b).trim();
    const items:Array<Record<string,string>>=[];let generation:string|undefined;
    for(const [i,one] of drafts.entries()) {
      let draft=this.validateDraft(one);
      const dayOf=(f:Record<string,string>)=>(f.start??f.day??'').slice(0,10);
      // Title and day: «Final de Base de Datos 2» can appear twice in one list with different dates.
      const before=previous.find(p=>same(p.title,draft.fields.title)&&dayOf(p)===dayOf(draft.fields))??previous.find(p=>same(p.title,draft.fields.title)&&previous.filter(q=>same(q.title,p.title)).length===1);
      if(before?._categoryApplied!==undefined)draft={...draft,fields:{...draft.fields,_categoryApplied:before._categoryApplied}};
      draft={...draft,fields:resolveExamDay(validateCalendarKind(draft.fields,message.text),message.text)};
      draft.fields.timezone=timezone;
      try {draft=await this.actions.prepare(client,ctx,draft);}
      catch(error) {
        if(!(error instanceof CalendarError))throw error;
        return this.complete(client,ctx,message,`No preparé la lista: el evento ${i+1} (${(draft.fields.title??'sin título').slice(0,80)}) tiene un problema. ${providerMessage(error)}`);
      }
      if(generation!==undefined&&draft.fields._generation!==generation)throw new CalendarError('conflict');
      generation=draft.fields._generation;
      items.push(Object.fromEntries(Object.entries(draft.fields).filter(([key])=>key!=='timezone')));
    }
    const draft:ActionDraft={type:'calendar.create_many',fields:{timezone,_generation:generation??'',_items:JSON.stringify(items)}};
    validateCalendarDraft(draft);
    const expires=new Date(this.now().getTime()+(this.options.pendingTtlMs??900000));
    if(pending?.draft.type==='calendar.create_many') {
      await client.query(`UPDATE nexo.assistant_operations SET draft=$3,version=version+1,updated_at=$4,expires_at=$5
        WHERE owner_id=$1 AND id=$2 AND status='pending'`,[ctx.userId,pending.id,JSON.stringify(draft),this.now(),expires]);
      const text=await this.preview(client,ctx,{...pending,draft,version:pending.version+1});
      if(text.length>3500)return this.tooLong(client,ctx,message,pending.id);
      return this.complete(client,ctx,message,text);
    }
    if(pending)await client.query(`UPDATE nexo.assistant_operations SET status='cancelled',updated_at=$3 WHERE owner_id=$1 AND id=$2`,[ctx.userId,pending.id,this.now()]);
    const created=(await client.query(`INSERT INTO nexo.assistant_operations(owner_id,conversation_id,draft,expires_at)
      VALUES($1,$2,$3,$4) RETURNING id,draft,version,idempotency_key,expires_at`,[ctx.userId,ctx.conversationId,JSON.stringify(draft),expires])).rows[0] as unknown as Pending;
    const text=await this.preview(client,ctx,created);
    if(text.length>3500)return this.tooLong(client,ctx,message,created.id);
    return this.complete(client,ctx,message,text);
  }
  /** A list preview that does not fit in one WhatsApp message is never half-shown: the proposal is dropped. */
  private async tooLong(client:Queryable,ctx:AssistantContext,message:NormalizedMessage,id:string):Promise<Work> {
    await client.query(`UPDATE nexo.assistant_operations SET status='cancelled',updated_at=$3 WHERE owner_id=$1 AND id=$2 AND status='pending'`,[ctx.userId,id,this.now()]);
    return this.complete(client,ctx,message,'La lista no entra en un mensaje. Mandámela en partes (por ejemplo de a 8 eventos) y te muestro cada propuesta. No creé nada.');
  }
  private async apply(client:Queryable,ctx:AssistantContext,message:NormalizedMessage,intent:Interpretation,explicit:boolean):Promise<Work> {
    let pending=await this.pending(client,ctx);
    // A proposal to remember something is answered with a «sí»; anything else discards it and is handled as usual.
    if((pending?.draft.type==='memory.save'||pending?.draft.type==='itinerary.offer')&&intent.kind!=='confirm'&&intent.kind!=='cancel') {
      await client.query(`UPDATE nexo.assistant_operations SET status='cancelled',updated_at=$3 WHERE owner_id=$1 AND id=$2`,[ctx.userId,pending.id,this.now()]);
      pending=undefined;
    }
    const proposal=intent.kind==='reply'||intent.kind==='correct'||intent.kind==='draft'?intent.memoria:undefined;
    const asked=intent.kind==='reply'&&asksToRemember(message.text);
    const checked=await this.checkProposal(client,ctx,message,proposal,asked);
    // «Acordate de que…» is the explicit request: the validated proposal is saved now and the reply shows exactly what was saved.
    if(intent.kind==='reply'&&asked) {
      if(checked.item&&this.options.memory?.save) {
        const saved=await this.options.memory.save(client,ctx,message,formatValue(checked.item));
        if(saved.purgeContext)await purgeConversationContext(client,ctx,this.now());
        return this.complete(client,ctx,message,saved.reply,false);
      }
      return this.complete(client,ctx,message,checked.rejected?rejectionReply[checked.rejected]:memoryHelp,false);
    }
    // Safety net (T-048): a request to delete events is never an agenda read, whatever the model returned. Nothing is
    // proposed or deleted; the user is asked for the title and the end date (no extra model call).
    const legacy=intent.kind==='query'?this.legacyAgenda(intent,message.text,await this.zoneOf(client,ctx)):undefined;
    if((intent.kind==='agenda'||legacy)&&asksToDeleteEvents(message.text)) {
      this.log({code:'delete_request_not_agenda',count:1});
      return this.complete(client,ctx,message,deleteNotAgendaReply);
    }
    if(intent.kind==='agenda')return this.agendaRead(client,ctx,message,intent);
    if(legacy)return this.agendaRead(client,ctx,message,legacy.agenda,legacy.kinds);
    if(intent.kind==='query') {
      const query={...intent.query,fields:{...intent.query.fields}};
      if(query.type==='reminder.list') {
        if(!this.options.reminders)return this.complete(client,ctx,message,'Los recordatorios no están habilitados.');
        const out=await this.options.reminders.list(client,ctx.userId);
        return this.complete(client,ctx,message,out.text,true,out.stored);
      }
      if(query.type==='budget.status')return this.complete(client,ctx,message,describeMetaStatus(await metaStatus(client,ctx.userId)));
      if(query.type.startsWith('notes.')) {
        if(!this.options.notes)return this.complete(client,ctx,message,notesMessages.not_connected!);
        if(query.type==='notes.search'&&this.options.notesAnswer) {
          if(Object.keys(query.fields).some(k=>k!=='q'&&k!=='previa')||query.fields.previa!==undefined&&query.fields.previa!=='si')throw new NotesError('invalid');
          // Follow-up (T-054): only a validated earlier search of this conversation counts; otherwise `previa` is ignored.
          const prior=query.fields.previa==='si'&&!startsNewRequest(message.text)?await this.lastNotesSearch(client,ctx):undefined;
          const askedQ=query.fields.q?.trim()??'';
          const q=askedQ||prior?.q||(query.fields.previa==='si'?message.text.trim().slice(0,200):'');
          let found:NoteSearch,missing:string[]=[];
          if(prior) {
            const again=await this.options.notes.readPaths(client,ctx,prior.paths);missing=again.missing;
            const fresh=askedQ&&askedQ!==prior.q?await this.options.notes.find(client,ctx,askedQ):undefined;
            const seen=new Set((fresh?.results??[]).map(h=>h.path));
            found={results:[...(fresh?.results??[]),...again.results.filter(h=>!seen.has(h.path))],partial:fresh?.partial??false,total:fresh?.total,omitted:fresh?.omitted,candidatesCut:fresh?.candidatesCut};
          } else found=await this.options.notes.find(client,ctx,q);
          const text=formatHits(found);
          // A follow-up is marked so the next follow-up can walk back to the original question (chained corrections).
          const stored=`[Búsqueda en notas${prior?' (seguimiento)':''}${q?` «${q.replace(/[«»[\]\n]/g,' ').slice(0,200)}»`:''}: ${storedPaths(found.results.map(h=>h.path))}]`;
          // The answer step is a second inference: it needs its own reservation, or it falls back to the list.
          if(found.results.length&&await reserveUsage(client,ctx.userId,`${budgetKey(message.id)}:notes`,1,'llm_tokens','tokens',this.options.llmBudgetTokens??32768)) {
            const turn=(await client.query('SELECT claim_id FROM nexo.assistant_turns WHERE owner_id=$1 AND message_id=$2',[ctx.userId,message.id])).rows[0];
            const timezone=String((await client.query('SELECT timezone FROM nexo.assistant_settings WHERE owner_id=$1',[ctx.userId])).rows[0]?.timezone??'UTC');
            const style=(await this.options.memory?.retrieve(client,ctx,'')??[]).filter(m=>m.category==='preference'&&(m.key.startsWith('style.')||m.key.startsWith('response.'))).map(m=>`${m.key.startsWith('style.')?'':`${m.key}: `}${m.value}`);
            const question=prior?fitQuestion(prior.question,message.text):message.text;
            return {answer:{claim:String(turn?.claim_id??''),question,timezone,found,fallback:text,stored,style,missing}};
          }
          return this.complete(client,ctx,message,text,true,stored);
        }
        // T-067: a question over one named note («¿a qué hora salgo?») is answered from it, not shown raw. Own reservation, else the note as today.
        if(query.type==='notes.get'&&this.options.notesAnswer&&asksAboutMail(message.text)) {
          if(Object.keys(query.fields).some(k=>k!=='noteId'))throw new NotesError('invalid');
          const one=await this.options.notes.readNote(client,ctx,query.fields.noteId??'');
          const stored=`[Nota mostrada: ${String(query.fields.noteId??'').slice(0,300)}]`;
          if(await reserveUsage(client,ctx.userId,`${budgetKey(message.id)}:notes`,1,'llm_tokens','tokens',this.options.llmBudgetTokens??32768)) {
            const turn=(await client.query('SELECT claim_id FROM nexo.assistant_turns WHERE owner_id=$1 AND message_id=$2',[ctx.userId,message.id])).rows[0];
            const timezone=await this.zoneOf(client,ctx);
            const style=(await this.options.memory?.retrieve(client,ctx,'')??[]).filter(m=>m.category==='preference'&&(m.key.startsWith('style.')||m.key.startsWith('response.'))).map(m=>`${m.key.startsWith('style.')?'':`${m.key}: `}${m.value}`);
            return {answer:{claim:String(turn?.claim_id??''),question:message.text.slice(0,2200),timezone,found:{results:[one.hit],partial:false},fallback:one.shown,stored,style,missing:[]}};
          }
          return this.complete(client,ctx,message,one.shown,true,stored);
        }
        const text=await this.options.notes.query(client,ctx,query as import('./contracts.js').NotesQuery);
        // Note text is shown once and not replayed to the model as history (prompt-injection boundary).
        // Search history keeps only the matching paths (for follow-ups), never the snippets.
        const stored=query.type==='notes.get'?`[Nota mostrada: ${String(query.fields.noteId??'').slice(0,300)}]`
          :query.type==='notes.search'?text.replace(/: «[^\n]*»$/gm,''):undefined;
        return this.complete(client,ctx,message,text,true,stored);
      }
      if(query.type.startsWith('gmail.')) {
        if(!this.options.gmail)return this.complete(client,ctx,message,'Conectá Gmail antes de consultar correos.');
        let gmailQuery=query as import('./contracts.js').GmailQuery;
        if(gmailQuery.type==='gmail.list') {
          // Live test 2026-12-01: Gemini carried «facultad» over from the previous turn. One account only when this message names it.
          const rest=Object.fromEntries(Object.entries(gmailQuery.fields).filter(([key])=>key!=='account'));const named=gmailAccountNamed(message.text);
          gmailQuery={...gmailQuery,fields:named?{...rest,account:named}:rest};
        }
        const mail=await this.options.gmail.query(client,ctx,gmailQuery,await this.zoneOf(client,ctx),this.now());
        const items=mail.items??[];
        // T-060: a question about the content (not a list request) gets an answer step; its own reservation, else the plain list.
        // The account comes from the results (the query's own account), not from the user's words.
        const aboutMail=(gmailQuery.type==='gmail.search'||gmailQuery.type==='gmail.get'&&items.length===1)&&this.options.mailAnswer&&asksAboutMail(message.text);
        // T-067: an opened mail answered by the model keeps only a one-line list with its ref (so «abrí el 1» works), never the body.
        const mailStored=gmailQuery.type==='gmail.get'?`[Correo consultado]\n${storedLine(items[0]!)}`:mail.stored;
        // T-061: a trip question also reads the vault notes (up to 5) in the same answer call. A notes failure never breaks the mail answer.
        const notes:Array<{path:string;text:string;truncated:boolean}>=[];
        if(aboutMail&&this.options.notes&&travelQuestion(message.text)) {
          try {
            const zone=await this.zoneOf(client,ctx);const today=new Intl.DateTimeFormat('en-CA',{timeZone:zone,year:'numeric',month:'2-digit',day:'2-digit'}).format(this.now());
            const found=await this.options.notes.findTrip(client,ctx,{...travelNoteSearch(message.text,String(gmailQuery.fields.q??'')),today});
            let used=0;
            for(const h of found.results.slice(0,5)) {
              const text=h.text??h.excerpt;const size=Buffer.byteLength(JSON.stringify(text));
              if(used+size>mailNotesBytes)continue;
              used+=size;notes.push({path:h.path,text,truncated:h.truncated??false});
            }
          } catch(error) {this.log({code:'mail_notes_skipped',error:error instanceof Error?error.message:'unknown'});}
        }
        const notesLine=notes.length?`\n[Notas consultadas: ${storedPaths(notes.map(n=>n.path))}]`:'';
        const hint=notes.length?`\n\nNotas que pueden servir: ${notes.slice(0,3).map(n=>n.path).join('; ')}`:'';
        if(aboutMail&&(items.length>0||notes.length>0)
          &&await reserveUsage(client,ctx.userId,`${budgetKey(message.id)}:gmail`,1,'llm_tokens','tokens',this.options.llmBudgetTokens??32768)) {
          const turn=(await client.query('SELECT claim_id FROM nexo.assistant_turns WHERE owner_id=$1 AND message_id=$2',[ctx.userId,message.id])).rows[0];
          const timezone=await this.zoneOf(client,ctx);
          const style=(await this.options.memory?.retrieve(client,ctx,'')??[]).filter(m=>m.category==='preference'&&(m.key.startsWith('style.')||m.key.startsWith('response.'))).map(m=>`${m.key.startsWith('style.')?'':`${m.key}: `}${m.value}`);
          // History keeps the T-059 `stored` (list with refs) plus the note paths; never bodies, note text nor Gemini's answer.
          return {mailAnswer:{claim:String(turn?.claim_id??''),question:message.text.slice(0,2200),timezone,items,fallback:mail.text+hint,stored:mailStored.slice(0,notes.length?3300:4000)+notesLine,style,notes}};
        }
        if(aboutMail&&notes.length)return this.complete(client,ctx,message,mail.text+hint,true,mailStored.slice(0,3300)+notesLine);
        return this.complete(client,ctx,message,mail.text,true,query.type==='gmail.get'?emailBodyMarker:mail.stored.slice(0,4000));
      }
      query.fields.timezone=String((await client.query('SELECT timezone FROM nexo.assistant_settings WHERE owner_id=$1',[ctx.userId])).rows[0]?.timezone??'UTC');
      // The title filter comes only from the user's own words, never from the interpreter.
      delete query.fields._titleWords;
      const out=this.actions.query?await this.actions.query(client,ctx,query as import('./contracts.js').CalendarQuery):undefined;
      if(out&&typeof out==='object')return this.complete(client,ctx,message,out.text,true,out.stored);
      return this.complete(client,ctx,message,out??'Conectá tu cuenta de Google Calendar antes de consultar la agenda.');
    }
    if(intent.kind==='reply'||intent.kind==='clarify') {
      let text=intent.kind==='reply'?intent.text:intent.question;
      // Interpretation is never evidence that a provider performed an action. External success
      // messages come exclusively from ActionPort.execute, after the durable confirmation claim.
      const normalized=text.normalize('NFD').replace(/\p{M}/gu,'');
      if(/\b(envie|enviado|enviada|cree|creado|creada|agende|agendado|agendada|elimine|eliminado|eliminada|actualice|actualizado|actualizada|borre|borrado|borrada|modifique|modificado|modificada)\b|\b(?:I have|I successfully|I've|I)\s+(?:sent|created|deleted|updated|saved|added)|\b(?:event|email|note)\s+(?:was|has been)\s+(?:sent|created|deleted|updated|saved)/i.test(normalized)
        // Accented first-person preterites only: «agregué» is a claim, «¿querés que lo agregue?» is a question.
        ||/(?:^|[^\p{L}])(?:registré|guardé|anoté|agregué|cambié|edité|programé|escribí|añadí)(?![\p{L}])/iu.test(text.normalize('NFC'))
        // «Ya fueron eliminados» (live 2026-12-03): the plural of a finished deletion.
        ||/\b(?:fueron|han sido|quedaron|estan)\s+(?:ya\s+)?(?:(?:todos|todas)\s+)?(?:eliminad|borrad)[oa]s\b/i.test(normalized)
        // Wider forms are claims only as the answer to a deletion request: «el turno fue cancelado por la facultad» is not one.
        ||asksToDeleteEvents(message.text)&&(/\b(?:fue|fueron|han? sido|quedo|quedaron|estan?|ya)\s+(?:ya\s+)?(?:(?:todos|todas)\s+)?(?:eliminad|borrad|cancelad|quitad|sacad)(?:o|a|os|as)\b|\b(?:borramos|eliminamos|cancelamos)\b|\bya no (?:deberian? |van? a |vas a )?(?:aparec|estan?\b|figur|ver)/i.test(normalized)
          ||/(?:^|[^\p{L}])(?:cancelé|quité|saqué)(?![\p{L}])/iu.test(text.normalize('NFC'))))
        text=pending?'Todavía no hice ese cambio. Si querés que lo haga, respondé «sí» a la propuesta.':'Todavía no hice ese cambio. Puedo prepararlo para que lo confirmes.';
      if(/\b(?:response|reminder)\.(?:style|language|format)\b|\b(?:calendar|gmail|notes)\.(?:create|update|delete|send)\b|\b(?:owner_id|conversation_id|identity_id|idempotency_key)\b|\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i.test(text))
        text='Puedo ayudarte con eso. Decime si querés que lo explique de otra manera.';
      // A correction of an answer (no draft) that reveals a nickname or routine: ask in this same turn, never save.
      if(intent.kind==='reply'&&checked.item&&!pending&&!await this.options.memory?.isSaved?.(client,ctx,formatValue(checked.item))) {
        await this.proposeMemory(client,ctx,checked.item);
        text=`${text.slice(0,3000)}\n\n${memoryQuestion(checked.item)}`;
      }
      return this.complete(client,ctx,message,text);
    }
    if(intent.kind==='cancel') {
      if(pending)await client.query(`UPDATE nexo.assistant_operations SET status='cancelled',updated_at=$3 WHERE owner_id=$1 AND id=$2`,[ctx.userId,pending.id,this.now()]);
      return this.complete(client,ctx,message,pending?(pending.draft.type==='memory.save'?'Listo, no lo guardo.':pending.draft.type==='itinerary.offer'?'Listo, no agendo nada en Calendar.':'Listo, cancelé la propuesta.'):'No tengo nada pendiente.');
    }
    if(intent.kind==='confirm') {
      // The LLM cannot authorize an external write, even if its schema says confirm.
      if(!explicit)return this.complete(client,ctx,message,'Para seguir, confirmá la propuesta con un «sí».');
      if(!pending)return this.complete(client,ctx,message,'No tengo nada pendiente para confirmar.');
      if((intent.operationId&&intent.operationId!==pending.id)||(intent.version&&intent.version!==pending.version))
        return this.complete(client,ctx,message,'Esa confirmación no corresponde al borrador vigente de esta conversación.');
      if(pending.draft.type==='itinerary.offer')return this.proposeFromOffer(client,ctx,message,pending);
      if(pending.draft.type==='memory.save') {
        // Same transaction, no provider and no model call: the «sí» only writes the memory the user was shown.
        await client.query(`UPDATE nexo.assistant_operations SET status='succeeded',updated_at=$3 WHERE owner_id=$1 AND id=$2 AND status='pending'`,[ctx.userId,pending.id,this.now()]);
        const saved=this.options.memory?.save&&parseValue(pending.draft.fields.value)?await this.options.memory.save(client,ctx,message,pending.draft.fields.value!):{reply:'No pude guardarlo.',saved:false,purgeContext:false};
        if(saved.purgeContext)await purgeConversationContext(client,ctx,this.now());
        return this.complete(client,ctx,message,saved.reply,false);
      }
      const missing=this.missing(pending.draft);if(missing)return this.complete(client,ctx,message,missing);
      await client.query(`UPDATE nexo.assistant_operations SET status='executing',updated_at=$3
        WHERE owner_id=$1 AND id=$2 AND status='pending' AND version=$4`,[ctx.userId,pending.id,this.now(),pending.version]);
      // Commit this durable claim BEFORE any external effect; retries can never issue it again.
      await this.complete(client,ctx,message,unknownResult);
      return {action:pending};
    }
    if(intent.kind==='drafts')return this.proposeMany(client,ctx,message,intent.drafts,pending);
    if(intent.kind==='itinerario')return this.proposeItinerary(client,ctx,message,intent,pending);
    if(intent.kind==='correct'&&pending?.draft.type==='notes.itinerary')return this.complete(client,ctx,message,'Decime qué día o actividad del itinerario cambia y cómo (por ejemplo «el 04/01 el museo es a las 10» o «sacá el almuerzo del 05»).');
    // A list proposal is changed by sending the full list again (drafts); a single-field correction cannot say which event.
    if(intent.kind==='correct'&&pending?.draft.type==='calendar.create_many')return this.complete(client,ctx,message,'Decime qué evento de la lista cambia y cómo (por ejemplo «el 3 es a las 16» o «sacá el de Org de Compu»).');
    if(intent.kind==='correct'&&!pending)return this.complete(client,ctx,message,'No tengo una propuesta pendiente para cambiar.');
    // «Borrá/mové el evento X» with no eventId (the reference left the recent history, live test 2026-11-21): look the
    // title up in Calendar — the day mentioned for a delete, otherwise today ±7 days. One match: preview of the real
    // event; several: list them and ask; none: say so and ask the day.
    if(intent.kind==='draft'&&(intent.draft.type==='calendar.delete'||intent.draft.type==='calendar.update')&&!intent.draft.fields.eventId?.trim()&&intent.draft.fields.title?.trim()&&this.actions.find) {
      const title=intent.draft.fields.title.trim().replace(/[\r\n]/g,' ').slice(0,200);
      const timezone=String((await client.query('SELECT timezone FROM nexo.assistant_settings WHERE owner_id=$1',[ctx.userId])).rows[0]?.timezone??'UTC');
      // The model writes dates with the user's offset (or a bare day), so the first 10 characters are the local day.
      const day=intent.draft.type==='calendar.delete'&&/^\d{4}-\d{2}-\d{2}/.test(intent.draft.fields.start??'')?intent.draft.fields.start!.slice(0,10):undefined;
      const today=localIso(this.now(),timezone).slice(0,10);
      // Exact local days (a DST day lasts 23 or 25 h): from local midnight to the next local midnight.
      const from=zonedInstant(day??shiftDay(today,-7),'00:00',timezone),to=zonedInstant(day?nextDay(day):shiftDay(today,8),'00:00',timezone);
      let found=await this.actions.find(client,ctx,title,from.toISOString(),to.toISOString(),timezone);
      // «Cambiá el título de X a Y»: the model may send the NEW title. Then the current event is the one whose title the
      // user's own words mention; if none, ask which one instead of «No encontré» (the event does exist).
      if(!found.length&&intent.draft.type==='calendar.update') {
        const said=message.text.normalize('NFD').replace(/\p{M}/gu,'').toLowerCase();
        found=(await this.actions.find(client,ctx,'',from.toISOString(),to.toISOString(),timezone)).filter(e=>{const t=e.title.normalize('NFD').replace(/\p{M}/gu,'').toLowerCase().trim();return t.length>=4&&said.includes(t);});
        if(!found.length)return this.complete(client,ctx,message,'¿Qué evento querés cambiar? Decime su título actual o el día.');
      }
      const where=day?`del ${localWhen(zonedInstant(day,'12:00',timezone),timezone).split(',')[0]}`:'de esta semana';
      if(!found.length)return this.complete(client,ctx,message,`No encontré «${title}» en tu agenda ${where}. ¿Qué día es?`);
      if(found.length>1) {
        const lines=found.slice(0,10).map(e=>`- ${e.when.replace(/^./,c=>c.toUpperCase())} · ${e.title}`);
        const head=`Encontré ${found.length} eventos «${title}» en tu agenda ${where}:`;
        return this.complete(client,ctx,message,`${head}\n${lines.join('\n')}\n¿Cuál?`,true,`${head}\n${found.slice(0,10).map((e,i)=>`${lines[i]}${calendarRef(e.eventId)}`).join('\n')}\n¿Cuál?`);
      }
      intent={...intent,draft:{...intent.draft,fields:{...intent.draft.fields,eventId:found[0]!.eventId}}};
    }
    const oldFields=Object.fromEntries(Object.entries(pending?.draft.fields??{}).filter(([key])=>!key.startsWith('_')));
    let draft=this.validateDraft(intent.kind==='draft'?intent.draft:{type:pending!.draft.type,fields:{...oldFields,...intent.fields}});
    if(draft.type.startsWith('calendar.')) {
      if(intent.kind==='correct'&&draft.type!=='calendar.delete_many') {
        const internal=Object.fromEntries(Object.entries(pending!.draft.fields).filter(([key])=>key.startsWith('_')));
        if(intent.fields.eventId&&intent.fields.eventId!==pending!.draft.fields.eventId){delete internal._etag;delete internal._summary;}
        draft={...draft,fields:{...draft.fields,...internal}};
      }
      if(draft.type==='calendar.create'||draft.type==='calendar.update')draft={...draft,fields:validateCalendarKind(draft.fields,message.text)};
      if(draft.type==='calendar.create')draft={...draft,fields:resolveExamDay(draft.fields,message.text)};
      if(this.actions.prepare&&draft.type!=='calendar.delete'&&!draft.fields.timezone)draft.fields.timezone=String((await client.query('SELECT timezone FROM nexo.assistant_settings WHERE owner_id=$1',[ctx.userId])).rows[0]?.timezone??'UTC');
      // Bulk delete: the zone is the user's saved one (never the model's), and the list is always searched again.
      if(draft.type==='calendar.delete_many')draft.fields.timezone=await this.zoneOf(client,ctx);
      if(this.actions.prepare) {
        try {draft=await this.actions.prepare(client,ctx,draft);}
        catch(error) {
          // A proposal that cannot be rebuilt (too many events, none found…) must not leave the old list pending.
          if(pending?.draft.type==='calendar.delete_many')await client.query(`UPDATE nexo.assistant_operations SET status='cancelled',updated_at=$3 WHERE owner_id=$1 AND id=$2 AND status='pending'`,[ctx.userId,pending.id,this.now()]);
          throw error;
        }
      }
    }
    if(draft.type==='gmail.send'&&this.options.gmail)draft=await this.options.gmail.prepare(client,ctx,draft);
    if(draft.type.startsWith('reminder.')) {
      if(!this.options.reminders)throw new ReminderError('invalid');
      if(draft.type!=='reminder.cancel') {
        const timezone=String((await client.query('SELECT timezone FROM nexo.assistant_settings WHERE owner_id=$1',[ctx.userId])).rows[0]?.timezone??'UTC');
        const dueThisTurn=intent.kind==='draft'||(intent.kind==='correct'&&'due' in intent.fields);
        draft={...draft,fields:reminderFields(draft.fields,message.text,timezone,dueThisTurn)};
        // Moving an existing reminder to a day without a time keeps its hour («una semana más tarde» = same hour, a week
        // later); 09:00 is only for new reminders (live test 2026-11-21: 12/12 19:36 became 19/12 09:00).
        const day=draft.fields.due;
        if(draft.type==='reminder.update'&&day&&/^\d{4}-\d{2}-\d{2}$/.test(day)&&draft.fields.reminderId) {
          const current=(await client.query(`SELECT due_at FROM nexo.reminders WHERE owner_id=$1 AND id::text=$2 AND status='active'`,[ctx.userId,draft.fields.reminderId])).rows[0];
          if(current) {
            const p=Object.fromEntries(new Intl.DateTimeFormat('en-GB',{timeZone:timezone,hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).formatToParts(current.due_at instanceof Date?current.due_at:new Date(String(current.due_at))).map(x=>[x.type,x.value]));
            draft={...draft,fields:{...draft.fields,due:localIso(zonedInstant(day,`${p.hour}:${p.minute}`,timezone),timezone)}};
          }
        }
      }
      draft=await this.options.reminders.prepare(client,ctx,draft);
      // «Poné una alarma…», «alarma en/para…», «despertame…»: Nexo cannot ring the phone; the preview says so once.
      // Only a correction of that same proposal keeps the note; a new reminder never inherits it.
      const keep=intent.kind==='correct'&&Boolean(pending?.draft.fields._alarm);
      if(draft.type!=='reminder.cancel'&&(asksAlarm(message.text)||keep))draft={...draft,fields:{...draft.fields,_alarm:alarmNote}};
    }
    if(draft.type==='budget.update') {
      if(!this.options.budget)throw new BudgetError('denied');
      draft={...draft,fields:await this.options.budget.prepare(client,ctx.userId,draft.fields)};
    }
    if(draft.type.startsWith('notes.')) {
      if(!this.options.notes)throw new NotesError('not_connected');
      draft=await this.options.notes.prepare(client,ctx,draft,text=>this.options.memory?.resolveAlias?.(client,ctx,text,'folder')??Promise.resolve(undefined));
    }
    // A nickname or routine the model noticed in a correction rides on the draft; it is asked about only after the action ran.
    const remember=checked.item?formatValue(checked.item):intent.kind==='correct'?pending?.draft.fields._remember:undefined;
    if(remember)draft={...draft,fields:{...draft.fields,_remember:remember}};
    if(pending&&intent.kind==='correct') {
      await client.query(`UPDATE nexo.assistant_operations SET draft=$3,version=version+1,updated_at=$4,expires_at=$5
        WHERE owner_id=$1 AND id=$2 AND status='pending'`,[ctx.userId,pending.id,JSON.stringify(draft),this.now(),new Date(this.now().getTime()+(this.options.pendingTtlMs??900000))]);
      return this.complete(client,ctx,message,await this.preview(client,ctx,{...pending,draft,version:pending.version+1}));
    }
    if(pending)await client.query(`UPDATE nexo.assistant_operations SET status='cancelled',updated_at=$3 WHERE owner_id=$1 AND id=$2`,[ctx.userId,pending.id,this.now()]);
    const created=(await client.query(`INSERT INTO nexo.assistant_operations(owner_id,conversation_id,draft,expires_at)
      VALUES($1,$2,$3,$4) RETURNING id,draft,version,idempotency_key,expires_at`,
    [ctx.userId,ctx.conversationId,JSON.stringify(draft),new Date(this.now().getTime()+(this.options.pendingTtlMs??900000))])).rows[0] as unknown as Pending;
    return this.complete(client,ctx,message,await this.preview(client,ctx,created));
  }
  async respond(ctx:AssistantContext,message:NormalizedMessage):Promise<string> {
    if(!message.id||message.id.length>150||!message.text.trim()||message.text.length>4000||!['text','audio'].includes(message.kind)||!Number.isFinite(message.receivedAt.getTime()))throw new Error('invalid_assistant_message');
    const work:Work=await asUser(this.db,ctx.userId,async client=>{
      await this.authorize(client,ctx,message);
      // Opportunistic TTL cleanup for all this owner's conversations; no recalled memory is persisted here.
      await client.query(`UPDATE nexo.assistant_turns SET input_text=NULL,reply_text=NULL WHERE owner_id=$1 AND expires_at<=$2 AND (input_text IS NOT NULL OR reply_text IS NOT NULL)`,[ctx.userId,this.now()]);
      await client.query(`UPDATE nexo.assistant_operations SET
        status=CASE WHEN status='pending' THEN 'expired' ELSE status END,
        draft=CASE WHEN status<>'executing' AND expires_at<=$3 THEN '{}'::jsonb ELSE draft END,
        updated_at=$2 WHERE owner_id=$1 AND expires_at<=$2
        AND (status='pending' OR (status<>'executing' AND expires_at<=$3 AND draft<>'{}'::jsonb))`,
      [ctx.userId,this.now(),new Date(this.now().getTime()-(this.options.contextTtlMs??86400000))]);
      const duplicate=(await client.query(`SELECT conversation_id,reply_text,status FROM nexo.assistant_turns WHERE owner_id=$1 AND message_id=$2`,[ctx.userId,message.id])).rows[0];
      if(duplicate) {
        if(duplicate.conversation_id!==ctx.conversationId)throw new Error('message_scope_conflict');
        if(duplicate.status==='processing')return {reply:'El mensaje ya está en procesamiento. Si se interrumpió, enviá un mensaje nuevo.'};
        return {reply:String(duplicate.reply_text??'Este mensaje ya fue procesado; su contexto temporal caducó.').replace(/ \[ref (?:evento|recordatorio): [^\]\n]{1,1100}\]/g,'')};
      }
      // Serialize conversations in DB, including across independent processes. Expired inference claims
      // retain dedup but release the conversation; late responses cannot change a newer draft.
      await client.query(`UPDATE nexo.assistant_turns SET status='complete',input_text=NULL,reply_text=NULL WHERE owner_id=$1 AND conversation_id=$2 AND status='processing' AND created_at<$3`,[ctx.userId,ctx.conversationId,new Date(this.now().getTime()-120000)]);
      if((await client.query(`SELECT message_id FROM nexo.assistant_turns WHERE owner_id=$1 AND conversation_id=$2 AND status='processing'`,[ctx.userId,ctx.conversationId])).rows.length)throw new Error('conversation_busy');
      const claim=randomUUID();
      const credential=containsCredential(message.text);const sensitive=containsSensitiveStatement(message.text);
      await client.query(`INSERT INTO nexo.assistant_turns(owner_id,conversation_id,message_id,kind,input_text,status,claim_id,created_at,expires_at)
        VALUES($1,$2,$3,$4,$5,'processing',$6,$7,$8)`,[ctx.userId,ctx.conversationId,message.id,message.kind,credential||sensitive?null:message.text,claim,this.now(),new Date(this.now().getTime()+(this.options.contextTtlMs??86400000))]);
      if(credential)return this.complete(client,ctx,message,'Parece que compartiste una credencial. No la guardé ni la envié a Gemini. Evitá incluir contraseñas o tokens.',false);
      if(sensitive)return this.complete(client,ctx,message,'Este mensaje parece contener datos sensibles. No los guardé ni los envié a Gemini. Reformulá el pedido sin esos datos.',false);
      let deterministic=this.deterministic(message.text);
      // A pending proposal to remember something: only «sí» saves it and «no» declines; anything else discards it and goes on.
      const proposedMemory=['memory.save','itinerary.offer'].includes((await this.pending(client,ctx))?.draft.type??'');
      if(proposedMemory) {
        const answers=deterministic?.kind==='confirm'||deterministic?.kind==='cancel'||(!deterministic&&this.softConfirm(message.text));
        if(!answers) {
          await client.query(`UPDATE nexo.assistant_operations SET status='cancelled',updated_at=$3 WHERE owner_id=$1 AND conversation_id=$2 AND status='pending'`,[ctx.userId,ctx.conversationId,this.now()]);
          if(deterministic?.kind==='correct')deterministic=undefined;
        }
      }
      // «Cambiá el título de X a Y» with no proposal pending is a new request about an existing item, not a correction.
      if(deterministic?.kind==='correct'&&!await this.pending(client,ctx))deterministic=undefined;
      // A bare «sí» right after a proposed agenda runs it with no Gemini call; any other answer takes the normal path.
      if((deterministic?.kind==='confirm'&&!deterministic.operationId)||(!deterministic&&this.softConfirm(message.text))) {
        const agendaWork=await this.agendaYes(client,ctx,message);
        if(agendaWork)return agendaWork;
      }
      // A bare «no» right after a proposed agenda declines it and invites to clarify. Its reply replaces the stored proposal,
      // so a later «sí» finds nothing. «No, quiero…» is not bare: it takes the normal path as a new request.
      if(deterministic?.kind==='cancel'&&!await this.pending(client,ctx)&&parseProposal((await this.lastTurn(client,ctx,message))?.reply_text as string|null|undefined))
        return this.complete(client,ctx,message,agendaDeclinedReply);
      if(!deterministic&&this.softConfirm(message.text)&&await this.pending(client,ctx))deterministic={kind:'confirm'};
      if(deterministic) {
        const pendingKind=(await this.pending(client,ctx))?.draft.type.split('.')[0];
        try {return await this.apply(client,ctx,message,deterministic,true);}
        catch(error) {
          if(error instanceof CalendarError)return this.complete(client,ctx,message,providerMessage(error,pendingKind==='gmail'));
          if(error instanceof Error&&(error.message==='invalid_action_field'||error.name==='ZodError'))return this.complete(client,ctx,message,'El borrador contiene datos inválidos. No ejecuté ninguna acción.');
          throw error;
        }
      }
      // T-065: «abrí el N» is answered from the last stored mail list, in code: no model call, no LLM budget.
      const openN=this.options.gmail?openMailNumber(message.text):undefined;
      if(openN!==undefined) {
        const recent=(await client.query(`SELECT reply_text FROM nexo.assistant_turns WHERE owner_id=$1 AND conversation_id=$2 AND status='complete' AND expires_at>$3 AND message_id<>$4 AND reply_text IS NOT NULL ORDER BY sequence DESC LIMIT 6`,[ctx.userId,ctx.conversationId,this.now(),message.id])).rows;
        // Earlier «abrí el N» turns (marker only) are skipped; any other later answer means the list is no longer the last one.
        const last=recent.find(r=>!String(r.reply_text).startsWith(emailBodyMarker));
        const ref=last&&String(last.reply_text).includes('[ref correo:')?refOfLine(String(last.reply_text),openN):undefined;
        if(!ref)return this.complete(client,ctx,message,`No encuentro el correo ${openN} en la última lista. Pedime la búsqueda de nuevo.`);
        try {return await this.apply(client,ctx,message,{kind:'query',query:{type:'gmail.get',fields:{account:ref.account,messageId:ref.id}}},true);}
        catch(error) {
          if(error instanceof CalendarError)return this.complete(client,ctx,message,providerMessage(error,true));
          throw error;
        }
      }
      const memory=await this.options.memory?.handle(client,ctx,message);
      if(memory) {
        if(memory.purgeContext) {
          // A forgotten datum must not survive in a draft or a historical preview.
          await purgeConversationContext(client,ctx,this.now());
        }
        return this.complete(client,ctx,message,memory.reply,false);
      }
      const pending=await this.pending(client,ctx);
      const records=(await client.query(`SELECT input_text,reply_text FROM nexo.assistant_turns WHERE owner_id=$1 AND conversation_id=$2 AND status='complete' AND expires_at>$3 AND input_text IS NOT NULL ORDER BY sequence DESC LIMIT 6`,[ctx.userId,ctx.conversationId,this.now()])).rows.reverse();
      const history:LlmInput['history']=records.flatMap(row=>[{role:'user' as const,text:String(row.input_text).slice(0,1000)},{role:'assistant' as const,text:String(row.reply_text??'').slice(0,1000)}]);
      const settings=(await client.query('SELECT timezone FROM nexo.assistant_settings WHERE owner_id=$1',[ctx.userId])).rows[0];
      const memories=(await this.options.memory?.retrieve(client,ctx,message.text)??[]).slice(0,MAX_MODEL_MEMORIES).map(({category,key,value})=>({category,key,value}));
      const publicPending=pending?.draft.type==='notes.itinerary'
        // The model needs the days to send the whole itinerary back corrected; internal fields stay out.
        ?{type:pending.draft.type,fields:{ciudad:pending.draft.fields.ciudad??'',modo:pending.draft.fields.modo??'agregar',dias:pending.draft.fields._items??'[]'}}
        :pending?.draft.type==='calendar.create_many'
        // The model needs the list to send it back corrected; internal fields of each event stay out.
        ?{type:pending.draft.type,fields:{events:JSON.stringify((()=>{try {return createItems(pending.draft.fields._items);} catch {return [];}})().map(item=>Object.fromEntries(Object.entries(item).filter(([key])=>!key.startsWith('_')&&key!=='timezone'))))}}
        :pending?{...pending.draft,fields:Object.fromEntries(Object.entries(pending.draft.fields).filter(([key])=>!key.startsWith('_')))}:undefined;
      const timezone=String(settings?.timezone??'UTC');
      // The model gets the user's wall clock (with offset) and local days, never UTC: at 21:07 in Córdoba it is 00:07 UTC of the next day.
      const active=this.options.reminders?await this.options.reminders.context(client,ctx.userId,10):[];
      const input:LlmInput={text:message.text,history,memories,timezone,...localContext(this.now(),timezone),...(active.length?{reminders:active}:{}),...(publicPending?{pending:publicPending}:{})};
      // The provider caps the input at 24 KB: first the oldest history goes, then the least recent memories.
      const inputSize=()=>Buffer.byteLength(JSON.stringify(input));
      while(inputSize()>24000&&input.history.length>0)input.history=input.history.slice(2);
      while(inputSize()>24000&&input.memories.length>0)input.memories=input.memories.slice(0,-1);
      if(inputSize()>24000)return this.complete(client,ctx,message,'El contexto supera el límite. Reformulá tu pedido brevemente.');
      if(!await reserveUsage(client,ctx.userId,budgetKey(message.id),1,'llm_tokens','tokens',this.options.llmBudgetTokens??32768))return this.complete(client,ctx,message,'Por ahora llegaste al límite de uso disponible. Probá más tarde.');
      return {claim,input};
    });
    if('reply' in work)return work.reply;
    if('action' in work)return this.execute(ctx,message,work.action);
    if('answer' in work)return this.answerNotes(ctx,message,work.answer);
    if('mailAnswer' in work)return this.answerMail(ctx,message,work.mailAnswer);
    let interpretation:Interpretation;let outcome='confirmed';
    try {interpretation=interpretationSchema.parse(decodeModelStrings(await this.llm.interpret(work.input),message.text));}
    catch(error) {
      outcome='uncertain';
      const code=error instanceof Error&&/^llm_[a-z_]{1,60}$/.test(error.message)?error.message:'llm_unknown_error';
      if(ctx.job)await asUser(this.db,ctx.userId,client=>client.query(
        'INSERT INTO nexo.technical_traces(job_id,owner_id,code) VALUES($1,$2,$3)',[ctx.job!.id,ctx.userId,code])).catch(()=>undefined);
      interpretation={kind:'reply',text:code==='llm_rate_limited'
        ?llmRateLimitedReply:code==='llm_output_truncated'&&/itinerario/i.test(message.text)?'El itinerario es demasiado largo para procesarlo de una vez. Mandámelo en partes (por ejemplo de a 3 o 4 días). No guardé nada.':'No pude interpretar el pedido con seguridad. No ejecuté ninguna acción; podés reformularlo.'};
    }
    // Backup only: an event change with neither eventId nor title cannot be looked up deterministically. One follow-up
    // call gets the events of today ±7 days to pick from; otherwise the preview asks which event.
    const eventUnknown=(i:Interpretation)=>i.kind==='draft'&&(i.draft.type==='calendar.delete'||i.draft.type==='calendar.update')&&!i.draft.fields.eventId?.trim()&&!i.draft.fields.title?.trim();
    if(eventUnknown(interpretation)&&this.actions.find) {
      try {
        const events=await asUser(this.db,ctx.userId,async client=>{
          await this.authorize(client,ctx,message);
          if(!await reserveUsage(client,ctx.userId,budgetKey(message.id),2,'llm_tokens','tokens',this.options.llmBudgetTokens??32768))return [];
          const timezone=String((await client.query('SELECT timezone FROM nexo.assistant_settings WHERE owner_id=$1',[ctx.userId])).rows[0]?.timezone??'UTC');
          const today=zonedInstant(localIso(this.now(),timezone).slice(0,10),'00:00',timezone).getTime();
          return this.actions.find!(client,ctx,'',new Date(today-7*86400000).toISOString(),new Date(today+8*86400000).toISOString(),timezone);
        });
        // Same 24 KB cap as the provider: drop the oldest history, then the farthest events.
        const followUp:LlmInput={...work.input,events:[...events],note:eventFollowUpNote};
        const size=()=>Buffer.byteLength(JSON.stringify(followUp));
        while(size()>22000&&followUp.history.length>2)followUp.history=followUp.history.slice(2);
        while(size()>22000&&followUp.events!.length>1)followUp.events=followUp.events!.slice(0,-1);
        if(events.length&&size()<=22000) {
          const second=interpretationSchema.parse(decodeModelStrings(await this.llm.interpret(followUp),message.text));
          if(!eventUnknown(second))interpretation=second;
        }
      } catch {/* keep the first interpretation: the preview asks which event */}
    }
    // The model asked for the reminder list while the user asked to change or cancel one (production 2026-11-21: the
    // list became the final answer). One follow-up call with every active reminder lets it return the proposal.
    if(interpretation.kind==='query'&&interpretation.query.type==='reminder.list'&&this.options.reminders&&changesReminder(message.text)) {
      const full=await asUser(this.db,ctx.userId,async client=>{
        await this.authorize(client,ctx,message);
        if(!await reserveUsage(client,ctx.userId,budgetKey(message.id),2,'llm_tokens','tokens',this.options.llmBudgetTokens??32768))return [];
        return this.options.reminders!.context(client,ctx.userId,50);
      });
      // Keep the follow-up under the provider's 24 KB input cap: drop the farthest reminders, then the oldest history.
      const followUp:LlmInput={...work.input,reminders:[...full],note:followUpNote};
      const size=()=>Buffer.byteLength(JSON.stringify(followUp));
      while(size()>22000&&followUp.history.length>2)followUp.history=followUp.history.slice(2);
      while(size()>22000&&followUp.reminders!.length>1)followUp.reminders=followUp.reminders!.slice(0,-1);
      if(full.length&&size()<=22000) {
        try {
          const second=interpretationSchema.parse(decodeModelStrings(await this.llm.interpret(followUp),message.text));
          if(!(second.kind==='query'&&second.query.type==='reminder.list'))interpretation=second;
        } catch {/* keep the list as the answer */}
      }
    }
    const result=await asUser(this.db,ctx.userId,async client=>{
      await this.authorize(client,ctx,message);
      const claim=(await client.query(`SELECT claim_id,status FROM nexo.assistant_turns WHERE owner_id=$1 AND message_id=$2`,[ctx.userId,message.id])).rows[0];
      if(claim?.claim_id!==work.claim||claim.status!=='processing')throw new Error('assistant_claim_lost');
      await client.query(`UPDATE nexo.usage_reservations SET outcome=$3 WHERE owner_id=$1 AND operation_key=$2 AND metric='llm_tokens'`,[ctx.userId,budgetKey(message.id),outcome]);
      // A rejected schema (including injected internal fields) or failed interpreter is not an agenda plan.
      if(outcome==='uncertain'&&interpretation.kind==='reply')return this.complete(client,ctx,message,interpretation.text);
      try {return await this.apply(client,ctx,message,interpretation,false);}
      catch(error) {if(error instanceof CalendarError)return this.complete(client,ctx,message,providerMessage(error,interpretation.kind==='query'?interpretation.query.type.startsWith('gmail.'):interpretation.kind==='draft'?interpretation.draft.type==='gmail.send':false));if(error instanceof Error&&(error.message==='invalid_action_field'||error.name==='ZodError'))return this.complete(client,ctx,message,'El borrador contiene datos inválidos. No ejecuté ninguna acción.');throw error;}
    });
    if('answer' in result)return this.answerNotes(ctx,message,result.answer);
    if('mailAnswer' in result)return this.answerMail(ctx,message,result.mailAnswer);
    return 'reply' in result?result.reply:unknownResult;
  }
  /**
   * Last notes search of this conversation within the last 12 turns: its query, paths and the user's message that started it.
   * Only what we stored ourselves is read (query and paths, never note text or an answer).
   */
  private async lastNotesSearch(client:Queryable,ctx:AssistantContext):Promise<{q:string;paths:string[];question:string}|undefined> {
    const rows=(await client.query(`SELECT input_text,reply_text FROM nexo.assistant_turns WHERE owner_id=$1 AND conversation_id=$2 AND status='complete' AND expires_at>$3 AND input_text IS NOT NULL ORDER BY sequence DESC LIMIT 12`,[ctx.userId,ctx.conversationId,this.now()])).rows;
    // The newest search gives the query and the paths. If it was itself a follow-up, keep walking back to the original
    // question and carry the earlier corrections (oldest first), so a second correction does not lose the first question.
    let latest:{q:string;paths:string[]}|undefined;const corrections:string[]=[];
    for(const row of rows) {
      const match=/^\[Búsqueda en notas( \(seguimiento\))?(?: «([^»]*)»)?: ([^\]]*)\]$/.exec(String(row.reply_text??''));
      if(!match)continue;
      const input=String(row.input_text).trim();
      if(!latest) {
        const paths=match[3]==='sin resultados'?[]:match[3]!.split('; ').map(p=>p.trim()).filter(Boolean).slice(0,20);
        latest={q:(match[2]??'').trim(),paths};
      }
      if(match[1]){if(corrections.length<3)corrections.unshift(input.slice(0,350));continue;}
      return {...latest,question:[input.slice(0,600),...corrections.map(c=>`Corrección del usuario: ${c}`)].join('\n')};
    }
    // Only follow-ups left in the window (the original turn expired): use the oldest one as the question.
    return latest&&corrections.length?{...latest,question:corrections.join('\n')}:undefined;
  }
  /** Runs outside the DB transaction. Any failure falls back to the plain result list; the answer is never stored. */
  private async answerNotes(ctx:AssistantContext,message:NormalizedMessage,work:NotesAnswerWork):Promise<string> {
    const lost=work.missing?.length?`\n(Ya no encontré estas notas y las omití: ${work.missing.join(", ").slice(0,300)}.)`:"";
    let reply=work.fallback+lost;
    try {
      // Input budget (T-053): up to 20 notes in search order, 48 KB of note text in total; the rest is counted and named, never sent.
      const sent:Array<{path:string;text:string;truncated:boolean}>=[];const left:string[]=[];let used=0;
      for(const h of work.found.results.slice(0,20)) {
        const text=h.text??h.excerpt;const size=Buffer.byteLength(JSON.stringify(text));
        if(left.length||used+size>notesInputBytes){left.push(h.path);continue;}
        used+=size;sent.push({path:h.path,text,truncated:h.truncated??false});
      }
      const omitted=(work.found.omitted??0)+left.length+Math.max(0,work.found.results.length-20);
      const answer=await this.options.notesAnswer!.answer({question:work.question,now:localIso(this.now(),work.timezone),timezone:work.timezone,
        notes:sent,omitted,omittedPaths:left,partial:work.found.partial||(work.found.omitted??0)>0||!!work.found.candidatesCut,style:work.style});
      // A text-only answer still must not claim an external effect.
      if(!/\b(cree|creada|edite|editada|envie|enviada|borre|borrada|elimine|eliminada|modifique|modificada)\b/i.test(answer.normalize('NFD').replace(/\p{M}/gu,'')))reply=clipAnswer(normalizeNotesLine(answer,sent.map(n=>n.path)))+lost;
    } catch {/* keep the list */}
    return asUser(this.db,ctx.userId,async client=>{
      await this.authorize(client,ctx,message);
      const turn=(await client.query('SELECT claim_id,status FROM nexo.assistant_turns WHERE owner_id=$1 AND message_id=$2',[ctx.userId,message.id])).rows[0];
      if(String(turn?.claim_id)!==work.claim||turn?.status!=='processing')throw new Error('assistant_claim_lost');
      return (await this.complete(client,ctx,message,reply,true,work.stored)).reply;
    });
  }
  /** Runs outside the DB transaction (T-060). Any failure falls back to the plain list; neither the email body nor the answer is stored. */
  private async answerMail(ctx:AssistantContext,message:NormalizedMessage,work:MailAnswerWork):Promise<string> {
    let reply=work.fallback;
    try {
      const read=work.items.length?await this.options.gmail!.readForAnswer(ctx,work.items):{emails:[],omitted:0};
      const answer=await this.options.mailAnswer!.answer({question:work.question,now:localIso(this.now(),work.timezone),timezone:work.timezone,emails:read.emails,omitted:read.omitted,...(work.notes.length?{notes:work.notes}:{}),style:work.style});
      reply=composeMailReply(answer,work.items,work.notes.map(n=>n.path))??reply;
    } catch(error) {
      // Only a safe code reaches the log: never the question, an email or the model's text.
      this.log({code:'mail_answer_fallback',error:error instanceof Error?error.message:'unknown'});
    }
    return asUser(this.db,ctx.userId,async client=>{
      await this.authorize(client,ctx,message);
      const turn=(await client.query('SELECT claim_id,status FROM nexo.assistant_turns WHERE owner_id=$1 AND message_id=$2',[ctx.userId,message.id])).rows[0];
      if(String(turn?.claim_id)!==work.claim||turn?.status!=='processing')throw new Error('assistant_claim_lost');
      return (await this.complete(client,ctx,message,reply,true,work.stored)).reply;
    });
  }
  private async execute(ctx:AssistantContext,message:NormalizedMessage,claimed:Pending):Promise<string> {
    let pending=claimed;
    let reply=unknownResult;let status='uncertain';let stored:string|undefined;
    // `_remember` is ours (asked about after the action); providers never see it.
    const remember=pending.draft.fields._remember;
    pending={...pending,draft:{...pending.draft,fields:Object.fromEntries(Object.entries(pending.draft.fields).filter(([key])=>key!=='_remember'))}};
    try {
      await asUser(this.db,ctx.userId,client=>this.authorize(client,ctx,message));
      const result=pending.draft.type==='gmail.send'&&this.options.gmail
        ?await this.options.gmail.execute(ctx,pending.draft,pending.idempotency_key)
        :pending.draft.type.startsWith('reminder.')&&this.options.reminders
          ?await this.options.reminders.execute(ctx,pending.draft,pending.idempotency_key)
        :pending.draft.type==='budget.update'&&this.options.budget
          ?await this.options.budget.execute(ctx,pending.draft.fields,pending.draft,pending.idempotency_key)
        :pending.draft.type.startsWith('notes.')
          ?await (this.options.notes??{execute:async()=>{throw new Error('action_provider_unavailable');}}).execute(ctx,pending.draft,pending.idempotency_key)
          :await this.actions.execute(ctx,pending.draft,pending.idempotency_key);
      if(typeof result.text!=='string'||!result.text.trim()||result.text.length>4000)throw new Error('invalid_action_result');
      reply=result.text;const kept='stored' in result?result.stored:undefined;stored=typeof kept==='string'&&kept.length<=4000?kept:undefined;status='succeeded';
      // Calendar agent reminders become WhatsApp notifications right away (the hourly sync also keeps them current).
      if(pending.draft.type.startsWith('calendar.')&&this.options.reminders) {
        const reminders=this.options.reminders;
        try {await asUser(this.db,ctx.userId,client=>reminders.syncCalendar(client,ctx.userId));} catch {/* the hourly sync retries */}
      }
    } catch(error) {
      if(error instanceof CalendarError)reply=providerMessage(error,pending.draft.type==='gmail.send');
      // The note changed after the preview: nothing was written, so the preview is rebuilt on the current note (below).
      if(error instanceof NotesError&&error.code==='stale'&&pending.draft.type==='notes.itinerary')status='cancelled';
      if(error instanceof Error&&error.message==='action_provider_unavailable')reply='Todavía no puedo completar esa acción. No hice ningún cambio.';
    }
    // Failure here deliberately leaves the committed executing claim and unknown reply intact.
    await asUser(this.db,ctx.userId,async client=>{
      await this.authorize(client,ctx,message);
      await client.query(`UPDATE nexo.assistant_operations SET status=$3,updated_at=$4 WHERE owner_id=$1 AND id=$2 AND status='executing'`,[ctx.userId,pending.id,status,this.now()]);
      if(status==='cancelled'&&this.options.notes) {
        try {
          const fields=Object.fromEntries(Object.entries(pending.draft.fields).filter(([key])=>['ciudad','modo','_items','_warnings'].includes(key)));
          const fresh=await this.options.notes.prepare(client,ctx,{type:'notes.itinerary',fields});
          await client.query(`INSERT INTO nexo.assistant_operations(owner_id,conversation_id,draft,expires_at) VALUES($1,$2,$3,$4)`,
            [ctx.userId,ctx.conversationId,JSON.stringify(fresh),new Date(this.now().getTime()+(this.options.pendingTtlMs??900000))]);
          reply=`La nota cambió en GitHub desde la vista previa y no escribí nada. Esta es la propuesta con la nota actual:\n${this.itineraryPreview(fresh.fields)}`.slice(0,4000);
        } catch {/* the stale message stays */}
      }
      // T-057: after the note is really saved, offer to schedule its timed activities (never automatic; nothing is created yet).
      let offered=false;
      if(status==='succeeded'&&pending.draft.type==='notes.itinerary'&&this.actions.prepare) {
        try {
          const events=timedEvents(parseDays(pending.draft.fields._items).days),zone=cityZone(pending.draft.fields.ciudad??'');
          let extra='';
          if(events.length&&zone) {offered=true;extra=await this.offerCalendar(client,ctx,{ciudad:pending.draft.fields.ciudad!,path:pending.draft.fields._path??'',events,zone});}
          else if(events.length)extra=`Tiene actividades con hora, pero no conozco la zona horaria de ${pending.draft.fields.ciudad}, así que no ofrezco agendarlas.`;
          if(extra&&reply.length+extra.length+2<=4000&&(stored===undefined||stored.length+extra.length+2<=4000)){reply=`${reply}\n\n${extra}`;if(stored!==undefined)stored=`${stored}\n\n${extra}`;}
          else if(offered)await client.query(`UPDATE nexo.assistant_operations SET status='cancelled',updated_at=$3 WHERE owner_id=$1 AND conversation_id=$2 AND status='pending'`,[ctx.userId,ctx.conversationId,this.now()]);
        } catch {/* the note is saved; no offer */}
      }
      // The next part of a long list (T-057): offered after the previous one was confirmed and run.
      if(status==='succeeded'&&pending.draft.type==='calendar.create_many'&&pending.draft.fields._rest) {
        try {
          const r=JSON.parse(pending.draft.fields._rest) as Record<string,string>;
          const events=JSON.parse(r._events??'[]') as TimedEvent[];
          if(events.length&&r.timezone&&r.ciudad) {
            offered=true;
            const extra=await this.offerCalendar(client,ctx,{ciudad:r.ciudad,path:r._path??'',events,zone:r.timezone,rest:true});
            if(reply.length+extra.length+2<=4000&&(stored===undefined||stored.length+extra.length+2<=4000)){reply=`${reply}\n\n${extra}`;if(stored!==undefined)stored=`${stored}\n\n${extra}`;}
            else await client.query(`UPDATE nexo.assistant_operations SET status='cancelled',updated_at=$3 WHERE owner_id=$1 AND conversation_id=$2 AND status='pending'`,[ctx.userId,ctx.conversationId,this.now()]);
          }
        } catch {/* no offer for the rest */}
      }
      // The action ran: only now ask whether to remember what the correction revealed. Cancelled drafts never get here.
      const item=status==='succeeded'&&!offered?parseValue(remember):undefined;
      if(item&&this.options.memory?.save&&!await this.options.memory.isSaved?.(client,ctx,formatValue(item))) {
        const question=memoryQuestion(item);
        if(reply.length+question.length+2<=4000&&(stored===undefined||stored.length+question.length+2<=4000)) {
          await this.proposeMemory(client,ctx,item);
          reply=`${reply}\n\n${question}`;if(stored!==undefined)stored=`${stored}\n\n${question}`;
        }
      }
      await this.complete(client,ctx,message,reply,true,stored);
    });
    return reply;
  }
}
