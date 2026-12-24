import { asUser,type Database,type Queryable } from '../providers/database.js';
import { CalendarError } from '../calendar/http.js';

/** Exact texts required by the master plan (stage 8). Nothing is added to them. */
export const freeWarningText='Che, estás llegando al límite de consultas gratis';
export const finalNoticeText='Llegaste al límite de saldo disponible. El servicio queda suspendido hasta el próximo mes.';
const words:Record<number,string>={1:'un dólar',2:'dos dólares',3:'tres dólares',4:'cuatro dólares',5:'cinco dólares',10:'diez dólares'};
export function paidWarningText(limitMicros:number):string {
  const usd=limitMicros/1e6;
  return `Che, estás llegando al límite de ${words[usd]??`${usd.toLocaleString('es-AR')} dólares`}`;
}
const monthEnd=()=>new Date(Date.now()+32*86400000);
export interface MetaReservation {decision:'free'|'paid'|'exhausted'|'unconfigured';warn_free:boolean;warn_paid:boolean;final_notice:boolean;period:string}
export interface MetaStatus {period:string;currency:string;free_used:number;free_limit:number;paid_micros:number;paid_limit_micros:number;paid_warn_micros:number;price_micros:number;price_verified:boolean;exhausted:boolean;is_admin:boolean}

export async function reserveMeta(client:Queryable,owner:string,outgoing:unknown,attempt:number,phone:unknown):Promise<MetaReservation> {
  const row=(await client.query('SELECT * FROM nexo.reserve_meta_message($1,$2,$3,$4)',[owner,outgoing,attempt,phone])).rows[0];
  if(!row)throw new Error('meta_reservation_unavailable');
  return row as unknown as MetaReservation;
}
export async function metaStatus(client:Queryable,owner:string):Promise<MetaStatus> {
  const row=(await client.query('SELECT * FROM nexo.meta_budget_status($1)',[owner])).rows[0];
  if(!row)throw new Error('meta_status_unavailable');
  return {...row,free_used:Number(row.free_used),free_limit:Number(row.free_limit),paid_micros:Number(row.paid_micros),paid_limit_micros:Number(row.paid_limit_micros),
    paid_warn_micros:Number(row.paid_warn_micros),price_micros:Number(row.price_micros)} as MetaStatus;
}
export async function metaSuspended(client:Queryable,owner:string):Promise<boolean> {
  return (await metaStatus(client,owner)).exhausted;
}
/** Warnings consume budget like any other message; their keys make them once per period. */
export async function enqueueMetaWarnings(client:Queryable,owner:string,r:MetaReservation) {
  if(r.warn_free)await client.query('SELECT nexo.enqueue_notification($1,$2,$3,$4)',[owner,`meta:freewarn:${r.period}`,freeWarningText,monthEnd()]);
  if(r.warn_paid) {
    const status=await metaStatus(client,owner);
    await client.query('SELECT nexo.enqueue_notification($1,$2,$3,$4)',[owner,`meta:paidwarn:${r.period}`,paidWarningText(status.paid_limit_micros),monthEnd()]);
  }
}
/** Cut-off: marks the period and queues the single final notice (it may use the reserved slot). */
export async function exhaustMeta(client:Queryable,owner:string) {
  const row=(await client.query('SELECT * FROM nexo.meta_exhaust($1)',[owner])).rows[0];
  if(row?.final_notice===true)await client.query('SELECT nexo.enqueue_notification($1,$2,$3,$4)',[owner,`meta:final:${String(row.period)}`,finalNoticeText,monthEnd()]);
}
const usd=(micros:number)=>`USD ${(micros/1e6).toLocaleString('es-AR',{minimumFractionDigits:2,maximumFractionDigits:2})}`;
export function describeMetaStatus(s:MetaStatus):string {
  return [`Mensajes de WhatsApp de este mes (${s.period}): ${s.free_used} de ${s.free_limit} gratis usados.`,
    `Gasto en Meta: ${usd(s.paid_micros)} de ${usd(s.paid_limit_micros)} (aviso al llegar a ${usd(s.paid_warn_micros)}).`,
    `Tarifa por mensaje pago: ${usd(s.price_micros)}${s.price_verified?'':' (estimación conservadora, sin tarifa verificada)'}.`,
    ...(s.exhausted?['El servicio está suspendido hasta el próximo mes.']:[]),
    'Es un control interno de Nexo: Meta no ofrece un tope de gasto configurable y su factura puede diferir.'].join('\n');
}

const amount=(value:string|undefined):number|null=>{
  if(value===undefined||value.trim()==='')return null;
  const text=value.trim().replace(/^(?:usd|us\$|u\$s|\$)\s*/i,'').replace(',','.');
  if(!/^\d{1,4}(?:\.\d{1,6})?$/.test(text))throw new BudgetError('invalid');
  return Math.round(Number(text)*1e6);
};
export class BudgetError extends CalendarError {}
export const budgetMessages:Record<string,string>={
  invalid:'Indicá montos en dólares, por ejemplo «límite 3» o «aviso 2,50».',
  denied:'Ese cambio no está permitido: tu límite no puede superar el límite general y la tarifa la cambia el administrador.',
  conflict:'La propuesta ya fue procesada. No la repetiré automáticamente.',
};
/** Conversational limit change. The engine shows the preview and requires an explicit «sí»; an increase is flagged. */
export class MetaBudgetActions {
  constructor(private db:Database) {}
  async prepare(client:Queryable,owner:string,fields:Record<string,string>):Promise<Record<string,string>> {
    if(Object.keys(fields).some(k=>!['limit','warn','price'].includes(k)&&!k.startsWith('_')))throw new BudgetError('invalid');
    const limit=amount(fields.limit),warn=amount(fields.warn),price=amount(fields.price);
    if(limit===null&&warn===null&&price===null)throw new BudgetError('invalid');
    const s=await metaStatus(client,owner);
    if(price!==null&&!s.is_admin)throw new BudgetError('denied');
    const out={...fields};
    out._current=`límite ${usd(s.paid_limit_micros)}, aviso ${usd(s.paid_warn_micros)}, tarifa ${usd(s.price_micros)}`;
    if(limit!==null&&limit>s.paid_limit_micros)out._increase=`sube de ${usd(s.paid_limit_micros)} a ${usd(limit)}`;
    return out;
  }
  async execute(ctx:{userId:string;conversationId:string},fields:Record<string,string>,draft:unknown,key:string):Promise<{text:string}> {
    return asUser(this.db,ctx.userId,async client=>{
      const claim=(await client.query(`SELECT id FROM nexo.assistant_operations WHERE owner_id=$1 AND conversation_id=$2
        AND idempotency_key=$3 AND status='executing' AND draft=$4::jsonb FOR UPDATE`,[ctx.userId,ctx.conversationId,key,JSON.stringify(draft)])).rows[0];
      if(!claim)throw new BudgetError('conflict');
      try {await client.query('SELECT nexo.update_meta_limits($1,$2,$3,$4)',[ctx.userId,amount(fields.limit),amount(fields.warn),amount(fields.price)]);}
      catch(error) {if(error instanceof Error&&/meta_update_denied/.test(error.message))throw new BudgetError('denied');throw error;}
      const s=await metaStatus(client,ctx.userId);
      return {text:`Listo. ${describeMetaStatus(s).split('\n').slice(1,3).join(' ')}`};
    });
  }
}
