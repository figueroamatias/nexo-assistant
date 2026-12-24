import type { ActionDraft,ActionPort,AssistantContext,Interpretation,LlmInput,LlmPort } from './contracts.js';

/** Local demo only. No provider client, network or real calendar/mail/note state. */
export class SimulatedActions implements ActionPort {
  readonly executions:Array<{context:AssistantContext;draft:ActionDraft;idempotencyKey:string}>=[];
  private results=new Map<string,{text:string}>();
  async execute(context:AssistantContext,draft:ActionDraft,idempotencyKey:string) {
    const key=`${context.userId}:${idempotencyKey}`;
    const prior=this.results.get(key);if(prior)return prior;
    this.executions.push({context:structuredClone(context),draft:structuredClone(draft),idempotencyKey});
    const labels:Record<ActionDraft['type'],string>={
      'calendar.create':'la creación del evento','calendar.create_many':'la creación de los eventos','calendar.update':'el cambio del evento','calendar.delete':'la eliminación del evento','calendar.delete_many':'la eliminación de los eventos',
      'gmail.send':'el envío del correo','notes.create':'la creación de la nota','notes.update':'el cambio de la nota','notes.folder':'la creación de la carpeta','notes.itinerary':'la carga del itinerario',
      'reminder.create':'el recordatorio','reminder.update':'el cambio del recordatorio','reminder.cancel':'la cancelación del recordatorio','budget.update':'el cambio del límite','memory.save':'el guardado en la memoria','itinerary.offer':'la oferta de agendar',
    };
    const result={text:`Listo, simulé ${labels[draft.type]}. No hice cambios en servicios reales.`};
    this.results.set(key,result);return result;
  }
}

function dateAtZone(day:string,hour:string,timezone:string):string|undefined {
  const target=Date.parse(`${day}T${hour}:00Z`);if(!Number.isFinite(target))return undefined;
  // Iterate local offset so the simulator also respects DST. Ambiguous/nonexistent wall times clarify.
  const fmt=new Intl.DateTimeFormat('en-CA',{timeZone:timezone,year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23'});
  let value=target;
  for(let n=0;n<3;n++) {
    const parts=Object.fromEntries(fmt.formatToParts(new Date(value)).map(p=>[p.type,p.value]));
    const local=Date.parse(`${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:${parts.second}Z`);
    value+=target-local;
  }
  const check=Object.fromEntries(fmt.formatToParts(new Date(value)).map(p=>[p.type,p.value]));
  return `${check.year}-${check.month}-${check.day}T${check.hour}:${check.minute}`===`${day}T${hour}`?new Date(value).toISOString():undefined;
}
/** Restricted, deterministic Spanish demo interpreter. Inject explicitly; Gemini handles general language. */
export class LocalInterpreter implements LlmPort {
  async interpret(input:LlmInput):Promise<Interpretation> {
    const text=input.text.trim();const lower=text.toLowerCase();
    const iso=text.match(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?(?:Z|[+-]\d{2}:\d{2})/g)??[];
    const fields:Record<string,string>={};
    if(iso[0])fields.start=iso[0];if(iso[1])fields.end=iso[1];
    const title=/(?:título|titulo)(?: es|:)?\s+(.+)/i.exec(text);
    if(title)fields.title=title[1]!;
    const quoted=/[“"]([^”"]+)[”"]/.exec(text);if(quoted)fields.title=quoted[1]!;
    const time=/(?:a las|hora)\s+(\d{1,2})(?::(\d{2}))?/.exec(lower);
    if(time&&/mañana|hoy/.test(lower)) {
      const dayParts=Object.fromEntries(new Intl.DateTimeFormat('en-CA',{timeZone:input.timezone,year:'numeric',month:'2-digit',day:'2-digit'}).formatToParts(new Date(input.now)).map(p=>[p.type,p.value]));
      const date=new Date(`${dayParts.year}-${dayParts.month}-${dayParts.day}T12:00:00Z`);
      if(lower.includes('mañana'))date.setUTCDate(date.getUTCDate()+1);
      const start=dateAtZone(date.toISOString().slice(0,10),`${time[1]!.padStart(2,'0')}:${time[2]??'00'}`,input.timezone);
      if(start)fields.start=start;
    }
    if(time&&input.pending?.fields.start&&!fields.start) {
      const parts=Object.fromEntries(new Intl.DateTimeFormat('en-CA',{timeZone:input.timezone,year:'numeric',month:'2-digit',day:'2-digit'}).formatToParts(new Date(input.pending.fields.start)).map(p=>[p.type,p.value]));
      const start=dateAtZone(`${parts.year}-${parts.month}-${parts.day}`,`${time[1]!.padStart(2,'0')}:${time[2]??'00'}`,input.timezone);
      if(start) {
        fields.start=start;
        if(input.pending.fields.end) {
          const duration=Date.parse(input.pending.fields.end)-Date.parse(input.pending.fields.start);
          if(duration>0)fields.end=new Date(Date.parse(start)+duration).toISOString();
        }
      }
    }
    const duration=/(?:duración|duracion|dura|por)\s+(\d{1,3})\s*(minutos|min|horas|hora)/i.exec(lower);
    if(duration&&(fields.start??input.pending?.fields.start)) {
      const ms=Number(duration[1])*((duration[2]?.startsWith('hora'))?3600000:60000);
      fields.end=new Date(Date.parse(fields.start??input.pending!.fields.start!)+ms).toISOString();
    }
    if(input.pending) {
      const missing=['title','start','end'].find(key=>!input.pending!.fields[key]);
      if(!Object.keys(fields).length&&missing==='title')fields.title=text;
      if(!fields.end&&missing==='end'&&iso[0]){fields.end=iso[0];delete fields.start;}
      if(Object.keys(fields).length)return {kind:'correct',fields};
    }
    if(/(?:creá|crea|crear|agendá|agenda|agendar).*(?:evento|reunión|reunion)/i.test(text))return {kind:'draft',draft:{type:'calendar.create',fields}};
    // Demo agenda reads use the structured shape (the real model does the same); the backend converts the period to dates.
    if(/(?:qué|que)\s+tengo\b/.test(lower)) {
      const periodo=/semana que viene|próxima semana|proxima semana/.test(lower)?{tipo:'semana_que_viene' as const}:/esta semana/.test(lower)?{tipo:'esta_semana' as const}:/pasado mañana|pasado manana/.test(lower)?{tipo:'pasado_mañana' as const}:/mañana|manana/.test(lower)?{tipo:'mañana' as const}:/\bhoy\b/.test(lower)?{tipo:'hoy' as const}:{tipo:'sin_periodo' as const};
      return {kind:'agenda',periodo,tipos:[],destino:'calendar',certeza:'alta'};
    }
    if(/hola|buen día|buen dia/.test(lower))return {kind:'reply',text:input.memories.some(m=>m.key==='response.style'&&/brief|breve/i.test(m.value))?'Hola. ¿En qué te ayudo?':'Hola, soy Nexo. ¿En qué te puedo ayudar hoy?'};
    return {kind:'clarify',question:'En el simulador puedo preparar un evento: indicá título, inicio con zona horaria y fin o duración.'};
  }
}
