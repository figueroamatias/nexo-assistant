// Answer step over Gmail search results (T-060). Pure helpers: no I/O, no schema sent to Gemini.
import { plainLinks } from './outbound.js';
import { visibleLines,type MailItem } from '../gmail/present.js';

export interface MailEmail {n:number;account:string;date:string;from:string;subject:string;category:'promociones'|'social'|'principal';text:string;truncated:boolean}
export const mailBodyChars=4000,mailBodyCount=5,mailDataBytes=24*1024,mailAnswerChars=2500,mailReplyChars=3800;

export const categoryOf=(labelIds:readonly string[]|undefined):MailEmail['category']=>
  labelIds?.includes('CATEGORY_PROMOTIONS')?'promociones':labelIds?.includes('CATEGORY_SOCIAL')?'social':'principal';

/** Keeps the emails that fit in `max` bytes of JSON, in order; the rest is only counted. */
export function fitEmails(emails:MailEmail[],max=mailDataBytes):{emails:MailEmail[];omitted:number} {
  const kept:MailEmail[]=[];let used=0;
  for(const email of emails) {
    const size=Buffer.byteLength(JSON.stringify(email));
    if(used+size>max)break;
    used+=size;kept.push(email);
  }
  return {emails:kept,omitted:emails.length-kept.length};
}

/** Same filter as the notes answer: a text-only answer must not claim an external effect. */
export const claimsAction=(answer:string):boolean=>/\b(cree|creada|edite|editada|envie|enviada|borre|borrada|elimine|eliminada|modifique|modificada|mande|mandada|reenvie|reenviada)\b/i.test(answer.normalize('NFD').replace(/\p{M}/gu,''));

/** T-064: removes the sentences that offer «abrí el X» (also «abri», «abrí el correo X») when X is not the number of a listed email: the letter N, 0, a number outside the list,
 *  or any number when there are no emails. Undefined when nothing is left (the caller then falls back to the plain list). */
export function dropBadOpenOffers(answer:string,validNumbers:readonly number[]):string|undefined {
  const valid=new Set(validNumbers.map(String));
  const offer=/\babr[ií]\s+el(?:\s+(?:correo|mail))?\s+["«“'`]*\s*([\p{L}\p{N}]+)/giu;
  const listed=(x:string)=>valid.has(/^\d+$/.test(x)?String(Number(x)):x);
  const lead=/[\s,;:]*(?:(?:decime|avisame|pedime|si quer[eé]s|y)[\s,]+)*["«“'`\s]*$/iu;
  const parts=answer.split(/(?<=[.!?…])(\s+)/u);
  let out='';
  for(let i=0;i<parts.length;i+=2) {
    const sentence=parts[i]!;const gap=parts[i+1]??'';
    const bad=[...sentence.matchAll(offer)].find(m=>!listed(m[1]!));
    if(!bad){out+=sentence+gap;continue;}
    // Only the offer clause goes (from its separator to the end of the sentence); the useful text before it stays.
    const kept=sentence.slice(0,bad.index).replace(lead,'').trim();
    if(kept)out+=kept+(/[.!?…]+["»”')]*$/u.exec(sentence)?.[0]??'')+gap;
  }
  return out.trim()||undefined;
}

const clipLines=(text:string,max:number):string=>{
  if(text.length<=max)return text;
  const cut=text.lastIndexOf('\n',max);
  return (cut>0?text.slice(0,cut):text.slice(0,max)).trimEnd();
};

/** The visible reply: the answer (max 2500), a blank line, «Correos revisados:» and the numbered list of T-059 (same lines the user sees); 3800 in total.
 *  With notes (T-061) a final «Notas consultadas:» line with their paths (max 3), and with no emails a header saying so.
 *  Undefined means «use the plain list» (T-059's own text). clipLines, not conversation's clipAnswer: the answer has its own 2500 cap and no «Sigue» note (and conversation.ts imports this file). */
export function composeMailReply(answer:string,items:MailItem[],notePaths:readonly string[]=[]):string|undefined {
  const text=dropBadOpenOffers(plainLinks(answer),items.map(i=>i.n))?.trim();
  if(!text||claimsAction(text)||(!items.length&&!notePaths.length))return undefined;
  const tail=notePaths.length?`\n\nNotas consultadas: ${notePaths.slice(0,3).join('; ')}`.slice(0,500):'';
  const head=`${clipLines(text,mailAnswerChars)}\n\n${items.length?'Correos revisados:\n':'No hubo correos para esta búsqueda en Gmail.'}`;
  const list=items.length?clipLines(visibleLines(items),Math.max(0,mailReplyChars-head.length-tail.length)):'';
  return head+list+tail;
}
