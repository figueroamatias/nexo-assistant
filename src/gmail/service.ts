import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { ActionDraft,AssistantContext,GmailQuery } from '../assistant/contracts.js';
import { asUser,type Queryable } from '../providers/database.js';
import { CalendarError } from '../calendar/http.js';
import { chainReferences,encodeSubject,extractText,replySubject,type MimePart } from './mime.js';
import { categoryOf,fitEmails,mailBodyChars,mailBodyCount,type MailEmail } from '../assistant/mail-answer.js';
import { GmailOAuth,type GmailAccount } from './oauth.js';
import { formatSearch,formatSearchAll,formatUnread,mailDate,mailDateTime,mailMoment,senderName,type MailAccount,type MailItem,type MailSection } from './present.js';

const root='https://gmail.googleapis.com/gmail/v1/users/me';
const headerSchema=z.object({name:z.string(),value:z.string()});
const partSchema:z.ZodType<MimePart>=z.lazy(()=>z.object({mimeType:z.string().optional(),filename:z.string().optional(),headers:z.array(headerSchema).optional(),body:z.object({data:z.string().optional(),attachmentId:z.string().optional()}).optional(),parts:z.array(partSchema).optional()}));
export const UNREAD_INBOX='in:inbox is:unread category:primary';
/** The account the user's own words name, if any. The general list reads one account only when the message names it (Gemini may carry an account over from history). */
export function gmailAccountNamed(text:string):GmailAccount|undefined {
  const t=text.toLocaleLowerCase('es');
  const university=/\b(facultad|facu|universidad|uni|ucc)\b/u.test(t),personal=/\bpersonal\b/u.test(t);
  return university===personal?undefined:university?'university':'personal';
}
const messageSchema=z.object({id:z.string().min(1).max(512),threadId:z.string().max(512).optional(),snippet:z.string().max(10000).optional(),internalDate:z.string().max(20).optional(),labelIds:z.array(z.string()).optional(),payload:partSchema.optional()});
const pageSchema=z.object({messages:z.array(z.object({id:z.string()})).default([]),nextPageToken:z.string().optional()});
const historySchema=z.object({history:z.array(z.object({id:z.string(),messagesAdded:z.array(z.object({message:z.object({id:z.string().min(1).max(512)})})).default([])})).default([]),nextPageToken:z.string().optional(),historyId:z.string().optional()});
const profileSchema=z.object({historyId:z.string().min(1).max(40)});
const clean=(s:string,max=300)=>s.replace(/[\r\n\p{Cc}]/gu,' ').trim().slice(0,max);
const header=(message:z.infer<typeof messageSchema>,name:string,max=300)=>clean(message.payload?.headers?.find(h=>h.name.toLowerCase()===name)?.value??'',max);
/** sha256 of the normalized address (display name dropped, lowercased). The address itself is never stored. */
export function senderHash(from:string):string {
  const match=/<([^<>]+)>/.exec(from);
  return createHash('sha256').update((match?.[1]??from).trim().toLowerCase()).digest('hex');
}
const accountOf=(value:string|undefined):GmailAccount=>{if(value==='personal'||value==='university')return value;throw new CalendarError('invalid');};
const address=(value:string)=>/^[^\s@<>,;\r\n]+@[^\s@<>,;\r\n]+\.[^\s@<>,;\r\n]+$/.test(value);
function validateSend(draft:ActionDraft) {
  const f=draft.fields;
  if(draft.type!=='gmail.send'||Object.keys(f).some(k=>!['to','subject','body','replyToMessageId','_generation','_threadId','_messageId','_references'].includes(k))||
    f.to&&!address(f.to)||f.subject&&(/[\r\n]/.test(f.subject)||f.subject.length>300)||f.body&&f.body.length>10000)throw new CalendarError('invalid');
}
export class GmailService {
  constructor(readonly oauth:GmailOAuth,private classify?:(sender:string,subject:string)=>Promise<boolean>) {}
  private api(access:string,url:string,method='GET',body?:unknown) {
    return this.oauth.http.request(url,{method,headers:{authorization:`Bearer ${access}`,...(body?{'content-type':'application/json'}:{})},...(body?{body:JSON.stringify(body)}:{})},method==='GET');
  }
  async prepare(client:Queryable,ctx:AssistantContext,draft:ActionDraft):Promise<ActionDraft> {
    if(draft.type!=='gmail.send')return draft;
    validateSend(draft);
    const connection=await this.oauth.connection(client,ctx.userId,'personal');
    if(draft.fields._generation&&draft.fields._generation!==connection.generation)throw new CalendarError('conflict');
    const fields:Record<string,string>={...draft.fields,_generation:connection.generation};
    if(fields.replyToMessageId) {
      const original=await this.get(connection.access,fields.replyToMessageId);
      const from=header(original,'from');const match=/<([^<>\s]+@[^<>\s]+)>/.exec(from);
      const to=match?.[1]??from;
      if(!address(to))throw new CalendarError('invalid');
      const subject=header(original,'subject');
      if(!fields.to)fields.to=to;
      fields.subject=replySubject(fields.subject||subject);
      if(fields.subject.length>300)throw new CalendarError('invalid');
      if(original.threadId)fields._threadId=original.threadId;
      fields._messageId=header(original,'message-id');
      fields._references=chainReferences(header(original,'references',4000),fields._messageId);
    }
    return {...draft,fields};
  }
  async execute(ctx:AssistantContext,draft:ActionDraft,key:string):Promise<{text:string}> {
    validateSend(draft);
    const f=draft.fields;
    if(!f.to||!f.subject||!f.body||!f._generation)throw new CalendarError('invalid');
    const access=await asUser(this.oauth.db,ctx.userId,async client=>{
      const claim=(await client.query(`SELECT id FROM nexo.assistant_operations WHERE owner_id=$1 AND conversation_id=$2
        AND idempotency_key=$3 AND status='executing' AND draft=$4::jsonb FOR UPDATE`,[ctx.userId,ctx.conversationId,key,JSON.stringify(draft)])).rows[0];
      if(!claim)throw new CalendarError('permission');
      const connection=await this.oauth.connection(client,ctx.userId,'personal');
      if(connection.generation!==f._generation)throw new CalendarError('conflict');
      // Commit the attempt before the network call. An unknown outcome is never resent.
      const inserted=await client.query(`INSERT INTO nexo.gmail_send_attempts(owner_id,operation_key,status) VALUES($1,$2,'attempted') ON CONFLICT DO NOTHING RETURNING operation_key`,[ctx.userId,key]);
      if(inserted.rows.length!==1)throw new CalendarError('conflict');
      return connection.access;
    });
    const reply=Boolean(f._messageId&&/^<[^\r\n<>]+>$/.test(f._messageId));
    const references=reply?chainReferences(f._references??'',f._messageId!):'';
    const lines=[`To: ${f.to}`,`Subject: ${encodeSubject(reply?replySubject(f.subject):f.subject)}`,...(reply?[`In-Reply-To: ${f._messageId}`,`References: ${references}`]:[]),
      'MIME-Version: 1.0','Content-Type: text/plain; charset=UTF-8','Content-Transfer-Encoding: base64','',Buffer.from(f.body,'utf8').toString('base64')];
    const raw=Buffer.from(lines.join('\r\n'),'utf8').toString('base64url');
    const result=z.object({id:z.string().min(1)}).parse(await this.api(access,`${root}/messages/send`,'POST',{raw,...(f._threadId?{threadId:f._threadId}:{})}));
    await asUser(this.oauth.db,ctx.userId,client=>client.query(`UPDATE nexo.gmail_send_attempts SET status='sent',gmail_message_id=$3 WHERE owner_id=$1 AND operation_key=$2`,[ctx.userId,key,result.id]));
    return {text:`Envié el correo a ${f.to}. Asunto: ${f.subject}.`};
  }
  private async get(access:string,id:string,format:'full'|'metadata'='metadata') {
    if(!/^[\w-]{1,512}$/.test(id))throw new CalendarError('invalid');
    return messageSchema.parse(await this.api(access,`${root}/messages/${encodeURIComponent(id)}?format=${format}`));
  }
  async query(client:Queryable,ctx:AssistantContext,query:GmailQuery,timezone='UTC',now=new Date()):Promise<{text:string;stored:string;items?:MailItem[]}> {
    const f=query.fields;
    if(Object.keys(f).some(k=>!['account','q','messageId'].includes(k)))throw new CalendarError('invalid');
    // «¿Qué mails tengo?» / a search without an account reads every connected account (Gemini often omits it).
    if((query.type==='gmail.list'||query.type==='gmail.search')&&!f.account) {
      if(query.type==='gmail.search'&&(!f.q||f.q.length>200))throw new CalendarError('invalid');
      const sections:MailSection[]=[];let n=0;
      for(const account of ['personal','university'] as const) {
        let connection:Awaited<ReturnType<GmailOAuth['connection']>>;
        try {connection=await this.oauth.connection(client,ctx.userId,account);}
        catch(error) {if(error instanceof CalendarError&&error.code==='not_connected')continue;throw error;}
        const section=await this.listItems(connection.access,account,query.type==='gmail.list'?UNREAD_INBOX:f.q!,timezone,now,n);
        n+=section.items.length;sections.push(section);
      }
      if(!sections.length)throw new CalendarError('not_connected');
      if(query.type==='gmail.list')return formatUnread(sections);
      return {...formatSearchAll(f.q!,sections,sections.map(s=>s.account)),items:sections.flatMap(s=>s.items)};
    }
    const account=accountOf(f.account);
    const connection=await this.oauth.connection(client,ctx.userId,account);
    if(query.type==='gmail.get') {
      if(!f.messageId)throw new CalendarError('invalid');
      const message=await this.get(connection.access,f.messageId,'full');
      const content=extractText(message.payload).slice(0,2800)||clean(message.snippet??'',2800);
      const text=`De: ${header(message,'from')}\nFecha: ${mailDateTime({internalDate:message.internalDate,dateHeader:header(message,'date')},timezone)}\nAsunto: ${header(message,'subject')}\nContenido: ${content||'(sin texto disponible)'}`;
      // T-067: the opened message as a one-item list, so a question over it can go through the answer step.
      const item:MailItem={n:1,account,id:f.messageId,date:mailDate({internalDate:message.internalDate,dateHeader:header(message,'date')},timezone,now),from:header(message,'from'),subject:header(message,'subject'),
        labelIds:message.labelIds??[],snippet:clean(message.snippet??''),at:mailMoment(message.internalDate,header(message,'date'))?.getTime()};
      return {text,stored:text,items:[item]};
    }
    if(query.type==='gmail.search'&&(!f.q||f.q.length>200))throw new CalendarError('invalid');
    // gmail.list is the general «¿qué mails tengo?»: only unread mail in the Primary tab (user decision 2026-12-01, after the live test).
    // gmail.search keeps the user's own query over all mail; «no leídos» there is is:unread in q.
    if(query.type==='gmail.list')return formatUnread([await this.listItems(connection.access,account,UNREAD_INBOX,timezone,now,0)]);
    // T-060: the structured items travel with the text so the answer step needs no second search.
    const section=await this.listItems(connection.access,account,f.q!,timezone,now,0);
    return {...formatSearch(f.q!,section),items:section.items};
  }
  /** T-060 answer step over the items T-059 already listed (no second search): bodies of the first 5 only, the rest with their snippet; at most 24 KB. Runs outside any transaction. */
  async readForAnswer(ctx:AssistantContext,items:MailItem[]):Promise<{emails:MailEmail[];omitted:number}> {
    const accounts=new Set(items.map(i=>i.account));
    const tokens=new Map<MailAccount,string>();
    for(const account of accounts)tokens.set(account,(await asUser(this.oauth.db,ctx.userId,client=>this.oauth.connection(client,ctx.userId,account))).access);
    // The 10 most recent of the union (no date last); bodies for the 5 most recent of those; the list goes back in visible order.
    const recent=items.map((item,i)=>({item,i})).sort((a,b)=>(b.item.at??-Infinity)-(a.item.at??-Infinity)||a.i-b.i).slice(0,10);
    const rank=new Map(recent.map((r,k)=>[r.item,k]));
    const emails=await Promise.all(recent.slice().sort((a,b)=>a.i-b.i).map(async({item}):Promise<MailEmail>=>{
      let raw='';
      if(rank.get(item)!<mailBodyCount) {
        const msg=await this.get(tokens.get(item.account)!,item.id,'full');
        raw=extractText(msg.payload).replace(/[^\S\n]+/g,' ').replace(/(?!\n)\p{Cc}/gu,'').trim();
      }
      const body=raw||clean(item.snippet,600);const cut=body.length>mailBodyChars;
      return {n:item.n,account:item.account,date:item.date,from:senderName(item.from),subject:clean(item.subject,200),category:categoryOf(item.labelIds),
        text:cut?`${body.slice(0,mailBodyChars)} (recortado)`:body,truncated:cut};
    }));
    return fitEmails(emails);
  }
  private async listItems(access:string,account:GmailAccount,q:string,timezone:string,now:Date,offset:number):Promise<MailSection> {
    const page=pageSchema.parse(await this.api(access,`${root}/messages?${new URLSearchParams({maxResults:'10',q})}`));
    const messages=await Promise.all(page.messages.map(m=>this.get(access,m.id)));
    const items:MailItem[]=messages.map((m,i)=>({n:offset+i+1,account,id:m.id,date:mailDate({internalDate:m.internalDate,dateHeader:header(m,'date')},timezone,now),
      from:header(m,'from'),subject:header(m,'subject'),labelIds:m.labelIds??[],snippet:clean(m.snippet??''),at:mailMoment(m.internalDate,header(m,'date'))?.getTime()}));
    return {account,items,more:Boolean(page.nextPageToken)};
  }
  /** Run hourly by the stage 8 scheduler (and manually). Uses a per-connection history cursor, with the unread search as fallback. */
  async reviewImportant(owner:string,account:GmailAccount,onAlert?:(client:Queryable,alert:{sender:string;subject:string;messageId:string})=>Promise<void>):Promise<{alerts:Array<{sender:string;subject:string;messageId:string}>;mode:'cursor'|'search';seen:number;skipped:Record<string,number>}> {
    return asUser(this.oauth.db,owner,async client=>{
      const connection=await this.oauth.connection(client,owner,account);
      const cursor=(await client.query('SELECT review_history_id FROM nexo.gmail_connections WHERE owner_id=$1 AND account=$2',[owner,account])).rows[0]?.review_history_id as string|null|undefined;
      const alerts:Array<{sender:string;subject:string;messageId:string}>=[];
      // Counts per discard reason for the log (no sender or subject): why a pass produced no alert.
      const skipped:Record<string,number>={missing:0,read:0,sender_never:0,category:0,not_important:0,duplicate:0};let seen=0;
      const consider=async(id:string,onlyUnread:boolean)=>{
        seen++;
        let m:Awaited<ReturnType<typeof this.get>>;
        try {m=await this.get(connection.access,id);} catch(error) {if(error instanceof CalendarError&&error.status===404){skipped.missing!++;return;}throw error;}
        if(onlyUnread&&m.labelIds&&!m.labelIds.includes('UNREAD')){skipped.read!++;return;}
        const sender=header(m,'from'),subject=header(m,'subject');
        const pref=(await client.query('SELECT preference FROM nexo.gmail_sender_preferences WHERE owner_id=$1 AND account=$2 AND sender_hash=$3',[owner,account,senderHash(sender)])).rows[0]?.preference as string|undefined;
        if(pref==='never'){skipped.sender_never!++;return;}
        if(pref!=='always') {
          if(m.labelIds?.some(l=>l==='CATEGORY_PROMOTIONS'||l==='CATEGORY_SOCIAL')){skipped.category!++;return;}
          const rule=m.labelIds?.includes('IMPORTANT')||/urgente|importante|vence|plazo|examen|inscripci[oó]n|pago|seguridad/i.test(subject);
          if(!rule&&(!this.classify||!/recordatorio|fecha|solicitud|respuesta|confirmaci[oó]n/i.test(subject)||!await this.classify(sender,subject))){skipped.not_important!++;return;}
        }
        const inserted=await client.query(`INSERT INTO nexo.gmail_alerts(owner_id,account,message_id,sender,subject) VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING RETURNING message_id`,[owner,account,m.id,sender,subject]);
        if(inserted.rows.length){alerts.push({sender,subject,messageId:m.id});await onAlert?.(client,{sender,subject,messageId:m.id});}
        else skipped.duplicate!++;
      };
      const save=(id:string)=>client.query('UPDATE nexo.gmail_connections SET review_history_id=$3,reviewed_at=now() WHERE owner_id=$1 AND account=$2',[owner,account,id]);
      if(cursor) {
        const params=new URLSearchParams({startHistoryId:cursor,historyTypes:'messageAdded',labelId:'INBOX',maxResults:'100'});
        let pageToken:string|undefined,lastRecord:string|undefined,finalId:string|undefined,failed=false;
        try {
          for(let pages=0;pages<5;pages++) {
            if(pageToken)params.set('pageToken',pageToken);
            const page=historySchema.parse(await this.api(connection.access,`${root}/history?${params}`));
            for(const record of page.history) {
              for(const added of record.messagesAdded)await consider(added.message.id,true);
              lastRecord=record.id;
            }
            pageToken=page.nextPageToken;
            if(!pageToken){finalId=page.historyId??lastRecord;break;}
          }
        } catch(error) {if(error instanceof CalendarError&&error.status===404)failed=true;else throw error;}
        if(!failed) {
          // Complete pass: jump to the mailbox state reported by Gmail. Truncated pass: stop at the last record fully processed.
          const next=pageToken?lastRecord:finalId;
          if(next)await save(next);
          return {alerts,mode:'cursor' as const,seen,skipped};
        }
      }
      // Fallback: capture the mailbox historyId first so nothing arriving during the search is skipped.
      const start=profileSchema.parse(await this.api(connection.access,`${root}/profile`)).historyId;
      const params=new URLSearchParams({maxResults:'25',q:'is:unread newer_than:2d'});
      let pageToken:string|undefined,complete=false;
      for(let pages=0;pages<5;pages++) {
        if(pageToken)params.set('pageToken',pageToken);
        const page=pageSchema.parse(await this.api(connection.access,`${root}/messages?${params}`));
        for(const item of page.messages)await consider(item.id,false);
        pageToken=page.nextPageToken;if(!pageToken){complete=true;break;}
      }
      if(complete)await save(start);
      return {alerts,mode:'search' as const,seen,skipped};
    });
  }
}
