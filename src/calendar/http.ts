import { z } from 'zod';

export class CalendarError extends Error {
  constructor(public code:string,public status=0) {super(code);}
}
export function calendarMessage(error:unknown):string {
  const code=error instanceof CalendarError?error.code:'';
  const messages:Record<string,string>={
    not_connected:'Conectá tu cuenta de Google Calendar antes de continuar.',
    reconnect:'La autorización de Calendar caducó o fue revocada. Volvé a conectar tu cuenta.',
    permission:'Google rechazó el permiso. Revisá el consentimiento de Calendar.',
    conflict:'El evento cambió desde la vista previa. Consultalo y prepará una propuesta nueva antes de confirmar.',
    missing:'El evento ya no existe. Consultá Calendar para actualizar la propuesta.',
    invalid_date:'No entendí alguna de las fechas de la consulta. Decime el día o el rango de otra forma (por ejemplo «del 1/12 al 15/12»).',
    invalid_zone:'Tu zona horaria guardada no es válida. Decime en qué ciudad o zona estás (por ejemplo «America/Argentina/Cordoba»).',
    invalid:'Los datos de Calendar son inválidos. Revisá fechas, zona horaria y recordatorios.',
    invalid_color:'No reconozco ese color de Google Calendar. Decime un color como rojo, naranja, azul, gris, verde o violeta.',
    invalid_calendar:'No reconozco ese calendario.',
    invalid_recurrence:'La repetición no es válida. Indicá días de la semana y una fecha de fin dentro de un año.',
    calendar_denied:'No escribo en el calendario Familia; puedo crearlo en Principal o en Facultad.',
    series_edit:'Las series se cambian en Google Calendar. Nexo solo puede borrar una serie completa creada por Nexo.',
    series_foreign:'No borro una serie que no fue creada por Nexo. Cambiala en Google Calendar.',
    no_matches:'No encontré eventos con ese título en ese rango, así que no borro nada.',
    too_many:'Son más de 30 eventos o no entran en un mensaje, así que no borro nada. Acotá el rango y vuelvo a mostrártelos.',
    range_too_long:'Puedo borrar hasta 92 días por vez. Acotá la fecha límite.',
    rate_limit:'Google limitó las consultas. Intentá más tarde.',
  };
  return messages[code]??'Calendar no pudo verificar el resultado. No repitas una escritura sin consultar primero el evento.';
}

/** Fixed hosts only; never include response bodies or tokens in errors. */
export class GoogleHttp {
  constructor(private fetcher:typeof fetch=fetch,private sleep:(ms:number)=>Promise<void>=ms=>new Promise(resolve=>setTimeout(resolve,ms))) {}
  private async body(response:Response,limit:number):Promise<string> {
    const reader=response.body?.getReader();if(!reader)return '';
    const chunks:Uint8Array[]=[];let length=0;
    try {for(;;) {const part=await reader.read();if(part.done)break;length+=part.value.length;if(length>limit){await reader.cancel();throw new CalendarError('response_limit');}chunks.push(part.value);}}
    finally {reader.releaseLock();}
    return Buffer.concat(chunks).toString('utf8');
  }
  async request(url:string,init:RequestInit={},retry=false):Promise<unknown> {
    const parsed=new URL(url);
    if(parsed.protocol!=='https:'||!['www.googleapis.com','oauth2.googleapis.com','gmail.googleapis.com'].includes(parsed.hostname)||parsed.username||parsed.password)throw new CalendarError('invalid');
    for(let attempt=0;;attempt++) {
      const controller=new AbortController();const timer=setTimeout(()=>controller.abort(),10000);
      try {
        const response=await this.fetcher(url,{...init,redirect:'error',signal:controller.signal});
        let quota=response.status===429;
        if(response.status===403) {
          // Google also reports rate limits as 403. Inspect only reason codes,
          // never surface arbitrary provider text or token endpoint bodies.
          const raw=await this.body(response,16384);
          try {
            const shell=z.object({error:z.object({errors:z.array(z.object({reason:z.string()})).optional()})}).safeParse(JSON.parse(raw));
            quota=!!shell.success&&!!shell.data.error.errors?.some(e=>['rateLimitExceeded','userRateLimitExceeded'].includes(e.reason));
          }catch{quota=false;}
        }
        if(retry&&attempt<2&&(quota||response.status>=500)) {
          await response.body?.cancel();
          const delay=Math.min(5000,Math.max(250,Number(response.headers.get('retry-after')??0)*1000,250*2**attempt));
          await this.sleep(delay);continue;
        }
        if(!response.ok) {
          const code:Record<number,string>={400:'invalid',401:'reconnect',403:'permission',404:'missing',409:'conflict',410:'gone',412:'conflict',429:'rate_limit'};
          await response.body?.cancel();throw new CalendarError(quota?'rate_limit':code[response.status]??'unavailable',response.status);
        }
        if(response.status===204)return {};
        const raw=await this.body(response,1048576);if(!raw.trim())return {};
        try {return JSON.parse(raw);}catch{throw new CalendarError('unavailable');}
      } catch(error) {if(error instanceof CalendarError)throw error;throw new CalendarError('unavailable');}
      finally {clearTimeout(timer);}
    }
  }
}
export const eventSchema=z.object({
  id:z.string().min(1).max(1024),etag:z.string().max(1024).optional(),status:z.string().optional(),
  summary:z.string().max(4000).optional(),htmlLink:z.url().optional(),
  colorId:z.string().regex(/^\d{1,2}$/).optional(),recurringEventId:z.string().max(1024).optional(),
  start:z.object({date:z.string().optional(),dateTime:z.string().optional(),timeZone:z.string().optional()}).optional(),
  end:z.object({date:z.string().optional(),dateTime:z.string().optional(),timeZone:z.string().optional()}).optional(),
  transparency:z.string().optional(),recurrence:z.array(z.string()).optional(),
  reminders:z.object({useDefault:z.boolean().optional(),overrides:z.array(z.object({method:z.string(),minutes:z.number()})).optional()}).optional(),
  extendedProperties:z.object({private:z.record(z.string(),z.string()).optional()}).optional(),
});
export type CalendarEvent=z.infer<typeof eventSchema>;
export const pageSchema=z.object({items:z.array(eventSchema).default([]),nextPageToken:z.string().optional(),nextSyncToken:z.string().optional()});
