/** T-065: «abrí el N» is resolved in code from the last stored mail list, never by the model. Pure helpers. */
const verbs='abri|abrir|abrime|abrilo|mostrame|mostrar|lee|leer|leeme|ver';
const pattern=new RegExp(`^(?:${verbs})\\s+(?:el\\s+)?(?:(?:correo|mail|email|mensaje)\\s+)?(?:(?:numero|nro\\.?|n°|nº|n)\\s*)?(?:el\\s+)?0*(\\d{1,2})$`);

/** The line number asked for when the whole message is a bare request to open one listed mail; otherwise undefined. */
export function openMailNumber(text:string):number|undefined {
  const t=text.normalize('NFD').replace(/\p{M}/gu,'').toLowerCase()
    .replace(/[¿¡"'«»`*_]/g,'').replace(/[\s.,;:!?]+$/,'').replace(/^[\s.,;:!?]+/,'').replace(/\s+/g,' ').trim();
  const n=Number(pattern.exec(t)?.[1]);
  return Number.isInteger(n)&&n>=1?n:undefined;
}

export interface MailRef {account:'personal'|'university';id:string}
/** The ref at the END of line N of a stored list; undefined when there is no such line or it has no valid ref. */
export function refOfLine(stored:string,n:number):MailRef|undefined {
  for(const line of stored.split('\n')) {
    if(!line.startsWith(`${n}. `))continue;
    const m=/\[ref correo: (personal|university)\/([A-Za-z0-9_-]{1,200})\]$/.exec(line.trimEnd());
    return m?{account:m[1] as MailRef['account'],id:m[2]!}:undefined;
  }
  return undefined;
}
