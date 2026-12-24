import { afterAll,beforeAll,beforeEach,expect,it } from 'vitest';
import { createHash } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { adapter,migrate,seed,ownerA } from './helpers/database.js';
import { asUser } from '../src/providers/database.js';
import { GmailOAuth,gmailReadScope,gmailSendScope } from '../src/gmail/oauth.js';
import { GmailService } from '../src/gmail/service.js';
import { GoogleHttp } from '../src/calendar/http.js';
import { GitHubHttp } from '../src/notes/github.js';
import { NotesService } from '../src/notes/service.js';
import { ConversationEngine } from '../src/assistant/conversation.js';
import type { AssistantContext,Interpretation,LlmPort,MailAnswerPort,NotesAnswerPort } from '../src/assistant/contracts.js';

// Synthetic mailbox. No real data.
interface Mail {from:string;subject:string;labels?:string[];body?:string;date?:string}
let mails:Record<string,Mail>;let order:string[];let calls:string[];
let db:PGlite;let ctx:AssistantContext;let seq=0;let next:Interpretation;
type Input=Parameters<MailAnswerPort['answer']>[0];
let seen:Input[];let reply:string|Error;let nseen:Array<Parameters<NotesAnswerPort['answer']>[0]>=[];let nreply:string|Error='x';
const nanswerer:NotesAnswerPort={answer:async input=>{nseen.push(input);if(nreply instanceof Error)throw nreply;return nreply;}};
const answerer:MailAnswerPort={answer:async input=>{seen.push(input);if(reply instanceof Error)throw reply;return reply;}};
const json=(body:unknown,status=200)=>new Response(JSON.stringify(body),{status,headers:{'content-type':'application/json'}});
const fetcher:typeof fetch=async(input,init={})=>{
  const url=String(input);calls.push(`${init.method??'GET'} ${url}`);
  if(url.endsWith('/token'))return json({access_token:'fake-access',refresh_token:'fake-refresh',expires_in:3600,scope:`${gmailReadScope} ${gmailSendScope}`});
  if(url.includes('/messages?'))return json({messages:order.map(id=>({id}))});
  const id=/\/messages\/([^?]+)\?format=(\w+)/.exec(url);
  const m=id&&mails[id[1]!];
  if(m) {
    const full=id![2]==='full';
    return json({id:id![1],labelIds:['INBOX',...(m.labels??[])],snippet:`Resumen de ${m.subject}`,payload:{headers:[{name:'From',value:m.from},{name:'Subject',value:m.subject},{name:'Date',value:m.date??'Tue, 22 Dec 2026 10:00:00 -0300'}],
      ...(full&&m.body?{mimeType:'text/plain',body:{data:Buffer.from(m.body).toString('base64url')}}:{})}});
  }
  return json({},404);
};
// T-061: synthetic vault shaped like «Europa/». No real data.
const sha1=(x:string)=>createHash('sha1').update(x).digest('hex');
const files=new Map<string,string>([['Europa/Ruta.md','---\ntipo: transporte\nmodo: vuelo\n---\n# Ruta Argentina - Madrid\n- Vuelo XX 123: sale 27/12/2026 14:05 desde [[Aeropuerto Córdoba]]\n- Reserva DEMO12\n'],['Europa/00 Viaje.md','---\ntipo: viaje\n---\n# Viaje\nResumen del viaje a Madrid']]);let notes:NotesService;
const vaultFetcher:typeof fetch=async(input)=>{
  const path=decodeURIComponent(new URL(String(input)).pathname);const repo='/repos/user/vault';
  if(path===repo)return json({full_name:'user/vault',private:true,permissions:{push:true}});
  const rest=path.slice(repo.length);
  if(rest==='/branches/main')return json({commit:{sha:sha1('head')}});
  if(rest.startsWith('/git/trees/')) {
    const dirs=new Set([...files.keys()].flatMap(p=>p.split('/').slice(0,-1).map((_,i,a)=>a.slice(0,i+1).join('/'))));
    return json({truncated:false,tree:[...[...dirs].map(p=>({path:p,type:'tree',sha:sha1(p)})),...[...files].map(([p,t])=>({path:p,type:'blob',sha:sha1(t),size:t.length}))]});
  }
  if(rest.startsWith('/contents/')) {
    const text=files.get(rest.slice('/contents/'.length));
    return text===undefined?json({},404):json({type:'file',sha:sha1(text),size:text.length,content:Buffer.from(text).toString('base64'),encoding:'base64'});
  }
  if(rest.startsWith('/git/blobs/')) {
    const text=[...files.values()].find(t=>sha1(t)===rest.slice('/git/blobs/'.length));
    return text===undefined?json({},404):json({content:Buffer.from(text).toString('base64'),encoding:'base64'});
  }
  return json({},404);
};
const options={clientId:'fake-id',clientSecret:'fake-secret',redirectUri:'http://localhost:3000/oauth/gmail/callback',encryptionKey:Buffer.alloc(32,9).toString('base64'),uccDomain:'ucc.edu.ar'};
let gmail:GmailService;
let llmBudgetTokens=100;
const ask=(text:string,withAnswerer=true)=>new ConversationEngine(adapter(db),{interpret:async()=>next} as LlmPort,undefined,{gmail,notes,notesAnswer:nanswerer,...(withAnswerer?{mailAnswer:answerer}:{}),llmBudgetTokens})
  .respond(ctx,{id:`m-${seq++}`,text,kind:'text',receivedAt:new Date()});
const setMails=(list:Mail[])=>{mails={};order=list.map((m,i)=>{mails[`id${i}`]=m;return `id${i}`;});};
beforeAll(async()=>{
  db=new PGlite();await migrate(db);await seed(db);
  await db.exec(`INSERT INTO nexo.usage_budgets(owner_id,metric,unit,limit_amount) SELECT owner_id,'llm_tokens','tokens',100000 FROM (VALUES(NULL::uuid),('${ownerA}'::uuid)) owners(owner_id)`);
  const row=(await db.query<{id:string;identity_id:string}>('INSERT INTO nexo.conversations(owner_id,identity_id) SELECT owner_id,id FROM nexo.channel_identities WHERE owner_id=$1 RETURNING id,identity_id',[ownerA])).rows[0]!;
  ctx={userId:ownerA,conversationId:row.id,identityId:row.identity_id};
  notes=new NotesService(adapter(db),{encryptionKey:Buffer.alloc(32,7).toString('base64')},new GitHubHttp(vaultFetcher,async()=>{}));
  await notes.connect(ownerA,{repo:'user/vault',branch:'main',root:'',token:'github_pat_fake_token_for_tests_only'});
  const oauth=new GmailOAuth(adapter(db),options,new GoogleHttp(fetcher,async()=>{}));gmail=new GmailService(oauth);
  await asUser(adapter(db),ownerA,c=>c.query('INSERT INTO nexo.gmail_connections(owner_id,account,email,credentials,expires_at) VALUES($1,$2,$3,$4,$5)',[ownerA,'personal','person@example.com',oauth.cipher.encrypt(`${ownerA}:gmail:personal`,{access:'fake-access',refresh:'fake-refresh'}),new Date(Date.now()+3600000)]));
});
beforeEach(async()=>{seen=[];nseen=[];calls=[];reply='Respuesta de prueba.';nreply='Salís a las 14:05 según tu nota Ruta.';llmBudgetTokens=100;
  await db.exec('RESET ROLE; DELETE FROM nexo.assistant_turns; DELETE FROM nexo.usage_reservations; UPDATE nexo.usage_budgets SET allocated_amount=0,limit_amount=100000000; SET ROLE nexo_runtime');});
afterAll(async()=>{await db.close();});

const Q='¿A qué hora salgo de Argentina a Madrid? Mostrame la fecha y el mail de reserva';
const getNote=(id='Europa/Ruta')=>{next={kind:'query',query:{type:'notes.get',fields:{noteId:id}}};};
const getMail=()=>{next={kind:'query',query:{type:'gmail.get',fields:{account:'personal',messageId:'id0'}}};};
const BODY='Vuelo XX 123 sale el 27/12/2026 a las 14:05. Reserva DEMO12';
const history=()=>asUser(adapter(db),ownerA,c=>c.query('SELECT reply_text FROM nexo.assistant_turns WHERE owner_id=$1 ORDER BY sequence',[ownerA])).then(r=>JSON.stringify(r.rows));
const exhaust=()=>db.exec('RESET ROLE; UPDATE nexo.usage_budgets SET limit_amount=allocated_amount+100; SET ROLE nexo_runtime');

it('real case (a): a question over notes.get is answered from the note, not shown raw',async()=>{
  getNote();
  const out=await ask(Q);
  expect(nseen).toHaveLength(1);expect(nseen[0]!.notes).toHaveLength(1);expect(nseen[0]!.notes[0]!.path).toContain('Ruta');
  expect(nseen[0]!.notes[0]!.text).toContain('tipo: transporte');
  expect(out).toContain('según tu nota Ruta');expect(out).not.toContain('tipo: transporte');expect(out).not.toContain('[[');
  const h=await history();expect(h).not.toContain('14:05');expect(h).not.toContain('tipo: transporte');expect(h).toContain('Nota mostrada: Europa/Ruta');
});
it('notes.get question without budget or with a failing answerer falls back to the note as today',async()=>{
  getNote();await exhaust();
  const out=await ask(Q);
  expect(nseen).toHaveLength(0);expect(out).toContain('Nota: Europa/Ruta');expect(out).toContain('tipo: transporte');
  await db.exec('RESET ROLE; UPDATE nexo.usage_budgets SET allocated_amount=0,limit_amount=100000000; SET ROLE nexo_runtime');nreply=new Error('429');getNote();
  const out2=await ask(Q);expect(nseen).toHaveLength(1);expect(out2).toContain('tipo: transporte');
});
it('real case (b): a question over gmail.get goes through the mail answer with the trip notes',async()=>{
  setMails([{from:'Reservas Demo <reservas@aerolinea.example>',subject:'Confirmación de reserva DEMO12',body:BODY}]);getMail();
  reply='Salís el 27/12 a las 14:05.';
  const out=await ask(Q);
  expect(seen).toHaveLength(1);expect(seen[0]!.emails).toHaveLength(1);expect(seen[0]!.emails[0]!.text).toBe(BODY);
  expect(seen[0]!.notes?.length).toBeGreaterThan(0);
  expect(out.startsWith(reply)).toBe(true);expect(out).not.toContain('Contenido:');expect(out).toContain('Confirmación de reserva DEMO12');
  const h=await history();expect(h).not.toContain('14:05');expect(h).not.toContain('Vuelo XX');expect(h).toContain('[ref correo: personal/id0]');
  // «abrí el 1» works from that one-line list (T-065) and still shows the content.
  const open=await ask('abrí el 1');expect(open).toContain(BODY);
});
it('gmail.get question without budget or with a 429 falls back to the raw mail as today, no body in history',async()=>{
  setMails([{from:'Reservas Demo <reservas@aerolinea.example>',subject:'Confirmación',body:BODY}]);getMail();await exhaust();
  const out=await ask(Q);expect(seen).toHaveLength(0);expect(out).toContain('Contenido: '+BODY);
  await db.exec('RESET ROLE; UPDATE nexo.usage_budgets SET allocated_amount=0,limit_amount=100000000; SET ROLE nexo_runtime');reply=new Error('429');getMail();
  const out2=await ask(Q);expect(seen).toHaveLength(1);expect(out2).toContain('Contenido: '+BODY);
  expect(await history()).not.toContain('Vuelo XX');
});
it('negatives: «mostrame la nota X» and «abrí el mail» are not questions and show the content',async()=>{
  getNote('Europa/00 Viaje');
  const out=await ask('mostrame la nota Europa/00 Viaje');
  expect(nseen).toHaveLength(0);expect(out).toContain('tipo: viaje');
  setMails([{from:'Despegar <d@despegar.example>',subject:'Tu viaje',body:BODY}]);getMail();
  const out2=await ask('abrí el mail de Despegar');
  expect(seen).toHaveLength(0);expect(out2).toContain('Contenido: '+BODY);
  getMail();expect(await ask('abrí el 2')).toContain('No encuentro el correo 2');expect(seen).toHaveLength(0);
});
