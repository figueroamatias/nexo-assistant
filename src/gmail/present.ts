/** Pure formatting of Gmail lists for WhatsApp (T-059). No I/O. */
export type MailAccount='personal'|'university';
export interface MailItem {n:number;account:MailAccount;id:string;date:string;from:string;subject:string;labelIds:string[];snippet:string;at?:number;}
export interface MailSection {account:MailAccount;items:MailItem[];more:boolean;}
const accountLabel:Record<MailAccount,string>={personal:'Personal',university:'Facultad'};
const accountIcon:Record<MailAccount,string>={personal:'📧 Personal',university:'🎓 Facultad'};
export const MORE_NOTE='Te muestro los 10 más recientes; hay más, afiná la búsqueda.';
const strip=(s:string)=>s.replace(/[\r\n\p{Cc}]/gu,' ').replace(/\s+/g,' ').trim();

/** Visible name of a From header, without quotes or address; the address if there is no name. At most 40 characters. */
export function senderName(from:string):string {
  const text=strip(from);
  const angle=/^(.*?)<([^<>]*)>\s*$/.exec(text);
  const unquote=(s:string)=>s.replace(/^["'\s]+|["'\s]+$/g,'').replace(/"/g,'').trim();
  const name=angle?unquote(angle[1]!):'';
  const chosen=name||(angle?unquote(angle[2]!):unquote(text));
  return chosen.slice(0,40);
}
const parts=(date:Date,timezone:string)=>{
  let formatter:Intl.DateTimeFormat;
  try {formatter=new Intl.DateTimeFormat('en-GB',{timeZone:timezone,day:'2-digit',month:'2-digit',year:'numeric',hour:'2-digit',minute:'2-digit',hourCycle:'h23'});}
  catch {formatter=new Intl.DateTimeFormat('en-GB',{timeZone:'UTC',day:'2-digit',month:'2-digit',year:'numeric',hour:'2-digit',minute:'2-digit',hourCycle:'h23'});}
  return Object.fromEntries(formatter.formatToParts(date).map(p=>[p.type,p.value])) as Record<string,string>;
};
/** The moment of a message: internalDate (ms since epoch) first, then the Date header. */
export function mailMoment(internalDate:string|undefined,dateHeader:string|undefined):Date|undefined {
  if(internalDate&&/^\d{1,15}$/.test(internalDate)) {const d=new Date(Number(internalDate));if(!Number.isNaN(d.getTime()))return d;}
  if(dateHeader) {const d=new Date(dateHeader);if(!Number.isNaN(d.getTime()))return d;}
  return undefined;
}
/** dd/mm, or dd/mm/aaaa when the year is not the current one (in the user's zone). «s/f» without a valid date. */
export function mailDate(msg:{internalDate?:string;dateHeader?:string},timezone:string,now:Date):string {
  const at=mailMoment(msg.internalDate,msg.dateHeader);
  if(!at)return 's/f';
  const p=parts(at,timezone);
  return p.year===parts(now,timezone).year?`${p.day}/${p.month}`:`${p.day}/${p.month}/${p.year}`;
}
/** dd/mm/aaaa HH:MM in the user's zone, or «s/f». */
export function mailDateTime(msg:{internalDate?:string;dateHeader?:string},timezone:string):string {
  const at=mailMoment(msg.internalDate,msg.dateHeader);
  if(!at)return 's/f';
  const p=parts(at,timezone);
  return `${p.day}/${p.month}/${p.year} ${p.hour}:${p.minute}`;
}
/** Visible text never carries «|» or «<…>» even when a subject does. */
const visible=(s:string)=>strip(s.replace(/<[^<>]*>/g,' ').replace(/\|/g,'/'));
const LINE_FIELD=120;
const cap=(s:string)=>s.length>LINE_FIELD?`${s.slice(0,LINE_FIELD-1).trimEnd()}…`:s;
/** In the stored line a header can never forge a ref: brackets and «ref correo» are neutralized. */
const inert=(s:string)=>strip(s).replace(/[[\]]/g,' ').replace(/ref\s+correo/gi,'ref-correo').replace(/\s+/g,' ').trim();
const visibleLine=(i:MailItem)=>`${i.n}. ${i.date} · ${cap(visible(senderName(i.from)))||'(sin remitente)'} — ${cap(visible(i.subject))||'(sin asunto)'}`;
export const storedLine=(i:MailItem)=>`${i.n}. ${i.date} · ${cap(inert(i.from))||'(sin remitente)'} — ${cap(inert(i.subject))||'(sin asunto)'} [ref correo: ${i.account}/${i.id}]`;
/** The numbered visible lines of a list, as the user sees them in the T-059 list (no header, no refs). */
export const visibleLines=(items:MailItem[]):string=>items.map(visibleLine).join('\n');
/** Keeps whole lines only: a cut never lands inside a line (nor a ref). */
const fit=(head:string[],lines:string[],max=4000)=>{const out=[...head];let size=out.join('\n').length;for(const l of lines){if(size+1+l.length>max)break;out.push(l);size+=1+l.length;}return out.join('\n');};
const joinAccounts=(accounts:MailAccount[])=>accounts.map(a=>accountLabel[a]).join(' y ');
const total=(sections:MailSection[])=>sections.reduce((n,s)=>n+s.items.length,0);
const count=(n:number)=>`${n} ${n===1?'correo':'correos'}`;

/** Search: one account, header with the query and the count. */
export function formatSearch(q:string,section:MailSection):{text:string;stored:string} {
  const label=accountLabel[section.account].toLocaleLowerCase('es');
  const query=strip(q);
  if(!section.items.length)return {text:`No encontré correos para «${visible(query)}» en Gmail ${label}.`,stored:`[Gmail ${section.account} «${query}»: 0 correos]`};
  const text=fit([`Busqué «${visible(query)}» en Gmail ${label}: ${count(section.items.length)}.`,...(section.more?[MORE_NOTE]:[])],section.items.map(visibleLine));
  const stored=fit([`[Gmail ${section.account} «${inert(query)}»: ${count(section.items.length)}]`],section.items.map(storedLine));
  return {text,stored};
}
/** Unread list: one section per account read, numbering continues across sections. */
export function formatUnread(sections:MailSection[]):{text:string;stored:string} {
  if(!total(sections)) {
    const where=joinAccounts(sections.map(s=>s.account));
    return {text:`No tenés correos sin leer en Principal${where?` (${where})`:''}.`,stored:`[Gmail sin leer en Principal${where?` (${where})`:''}: 0 correos]`};
  }
  const text=['Correos sin leer en Principal:',...sections.flatMap(s=>[`${accountIcon[s.account]} (${s.items.length})`,...s.items.map(visibleLine),...(s.more?[MORE_NOTE]:[])])];
  const stored=sections.flatMap(s=>s.items.map(storedLine));
  return {text:fit([],text),stored:fit([`[Gmail sin leer en Principal: ${count(total(sections))}]`],stored)};
}

/** Search over several accounts (T-062): header with the accounts searched, one section per account WITH results, numbering continues across sections.
 *  With a single account searched it is exactly formatSearch. */
export function formatSearchAll(q:string,sections:MailSection[],searched:MailAccount[]):{text:string;stored:string} {
  if(searched.length===1&&sections.length<=1)return formatSearch(q,sections[0]??{account:searched[0]!,items:[],more:false});
  const query=strip(q);const n=total(sections);
  if(!n)return {text:`No encontré correos para «${visible(query)}» en Gmail ${searched.map(a=>accountLabel[a].toLocaleLowerCase('es')).join(' ni ')}.`,stored:`[Gmail ${searched.join('+')} «${inert(query)}»: 0 correos]`};
  const used=sections.filter(s=>s.items.length);
  const head=`Busqué «${visible(query)}» en Gmail ${searched.map(a=>accountLabel[a].toLocaleLowerCase('es')).join(' y ')}: ${count(n)}.`;
  const body=used.flatMap(s=>[`${accountIcon[s.account]} (${s.items.length})`,...s.items.map(visibleLine),...(s.more?[MORE_NOTE]:[])]);
  return {text:fit([head],body),stored:fit([`[Gmail ${searched.join('+')} «${inert(query)}»: ${count(n)}]`],used.flatMap(s=>s.items.map(storedLine)))};
}
