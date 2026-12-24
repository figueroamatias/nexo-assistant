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
import { travelNoteSearch } from '../src/assistant/outbound.js';
import { ConversationEngine } from '../src/assistant/conversation.js';
import type { AssistantContext,Interpretation,LlmPort,MailAnswerPort } from '../src/assistant/contracts.js';

// Synthetic mailbox. No real data.
interface Mail {from:string;subject:string;labels?:string[];body?:string;date?:string}
let mails:Record<string,Mail>;let order:string[];let calls:string[];
let db:PGlite;let ctx:AssistantContext;let seq=0;let next:Interpretation;
type Input=Parameters<MailAnswerPort['answer']>[0];
let seen:Input[];let reply:string|Error;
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
// T-063: synthetic vault with the shape of the real one («Europa/»). Invented contents.
const sha1=(x:string)=>createHash('sha1').update(x).digest('hex');
let treeReads=0;let files=new Map<string,string>();let notes:NotesService;
const vaultFetcher:typeof fetch=async(input)=>{
  const path=decodeURIComponent(new URL(String(input)).pathname);const repo='/repos/user/vault';
  if(path===repo)return json({full_name:'user/vault',private:true,permissions:{push:true}});
  const rest=path.slice(repo.length);
  if(rest==='/branches/main')return json({commit:{sha:sha1('head')}});
  if(rest.startsWith('/git/trees/')) {
    treeReads++;
    const dirs=new Set([...files.keys()].flatMap(p=>p.split('/').slice(0,-1).map((_,i,a)=>a.slice(0,i+1).join('/'))));
    return json({truncated:false,tree:[...[...dirs].map(p=>({path:p,type:'tree',sha:sha1(p)})),...[...files].map(([p,t])=>({path:p,type:'blob',sha:sha1(t),size:t.length}))]});
  }
  if(rest.startsWith('/git/blobs/')) {
    const text=[...files.values()].find(t=>sha1(t)===rest.slice('/git/blobs/'.length));
    return text===undefined?json({},404):json({content:Buffer.from(text).toString('base64'),encoding:'base64'});
  }
  return json({},404);
};
const options={clientId:'fake-id',clientSecret:'fake-secret',redirectUri:'http://localhost:3000/oauth/gmail/callback',encryptionKey:Buffer.alloc(32,9).toString('base64'),uccDomain:'ucc.edu.ar'};
let gmail:GmailService;
const search=(q='Argentina Madrid reserva')=>{next={kind:'query',query:{type:'gmail.search',fields:{account:'personal',q}}};};
const storedReply=async()=>String((await asUser(adapter(db),ownerA,c=>c.query('SELECT reply_text FROM nexo.assistant_turns WHERE owner_id=$1 ORDER BY sequence DESC LIMIT 1',[ownerA]))).rows[0]?.reply_text);
const promo=(i:number,l=['CATEGORY_PROMOTIONS']):Mail=>({from:i%2?'Aerolínea Demo <news@aerolinea.example>':'Agencia Demo <alertas@agencia.example>',subject:`Oferta ${i} a Madrid`,labels:l,body:`Comprá ya el vuelo ${i}`});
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
beforeEach(()=>{seen=[];calls=[];reply='Respuesta de prueba.';search();});
afterAll(async()=>{await db.close();});
const Q='¿A qué hora salgo de Argentina a Madrid? Mostrame la fecha y el mail de reserva';
const pasajeCba='Europa/Pasajes/2027-01-15 Córdoba - Madrid (Aerolinea Demo)';
const pasajeRoma='Europa/Pasajes/2027-01-10 Roma - Madrid (Aerolinea Demo)';
const vault=(extra:Record<string,string>={})=>new Map<string,string>(Object.entries({
  'Europa/00 Viaje.md':'# Viaje\nResumen del viaje a Europa.\n',
  'Europa/01 Pasajes.md':'# Pasajes\nIndice de pasajes y fechas.\n',
  'Europa/02 Pagos y comprobantes.md':'# Pagos\nComprobantes.\n',
  'Europa/Paises/Berlin/Berlín.md':'# Berlín\nEl vuelo a Madrid sale de Argentina; la reserva esta pendiente.\n',
  'Europa/Paises/Madrid/Madrid.md':'# Madrid\nCiudad base de la primera semana.\n',
  [`${pasajeRoma}.md`]:'# Roma - Madrid\nSalida 09:10\n',
  [`${pasajeCba}.md`]:'# Córdoba - Madrid\nSalida 14:05\nLocalizador DEMO12\n',
  'Europa/Pasajes/2027-02-05 Lisboa - Córdoba (Aerolinea Demo).md':'# Lisboa - Córdoba\nSalida 18:00\n',
  ...extra}));
const engine=(notesPort:unknown=notes)=>new ConversationEngine(adapter(db),{interpret:async()=>next} as LlmPort,undefined,{gmail,notes:notesPort as NotesService,mailAnswer:answerer,llmBudgetTokens:100,now:()=>new Date('2026-12-23T15:00:00Z')});
const askNotes=(text:string,notesPort:unknown=notes)=>engine(notesPort).respond(ctx,{id:`m-${seq++}`,text,kind:'text',receivedAt:new Date()});
it('regression: plain find on the synthetic vault misses the ticket note (Berlín wins), so the vault reproduces the real failure',async()=>{
  files=vault();
  const found=await asUser(adapter(db),ownerA,c=>notes.find(c,ctx,'vuelos Argentina Madrid reserva'));
  expect(found.results.map(r=>r.path)).toContain('Europa/Paises/Berlin/Berlín');
  expect(found.results.map(r=>r.path)).not.toContain(pasajeCba);
});
it('real case: the Córdoba - Madrid ticket enters first, whole, with the index note; at most 5 notes and 24 KB',async()=>{
  files=vault();setMails([promo(1),promo(2)]);reply='Salís a las 14:05.';
  const out=await askNotes(Q);
  const sent=seen[0]!.notes!;
  expect(sent[0]!.path).toBe(pasajeCba);expect(sent[0]!.text).toContain('Salida 14:05');expect(sent[0]!.truncated).toBe(false);
  const paths=sent.map(n=>n.path);
  expect(paths).toContain('Europa/01 Pasajes');expect(paths.length).toBeLessThanOrEqual(5);expect(new Set(paths).size).toBe(paths.length);
  expect(Buffer.byteLength(JSON.stringify(sent))).toBeLessThanOrEqual(24*1024);
  if(paths.includes('Europa/Paises/Berlin/Berlín'))expect(paths.indexOf('Europa/Paises/Berlin/Berlín')).toBeGreaterThan(0);
  const stored=await storedReply();
  expect(stored).toContain(`[Notas consultadas: ${pasajeCba}`);expect(stored).not.toContain('Salida 14:05');expect(out).toContain('14:05');
});
it('no places: the first note is the upcoming ticket (date >= today)',async()=>{
  files=vault();setMails([promo(1)]);search('reserva');
  await askNotes('¿a qué hora sale mi vuelo? mostrame el mail de reserva');
  expect(seen[0]!.notes![0]!.path).toBe(pasajeRoma);
});
it('hotel question: no ticket notes, keyword search is used',async()=>{
  files=vault({'Europa/Paises/Madrid/Hotel Demo.md':'# Hotel Demo\nHotel en Madrid, reserva confirmada.\n'});setMails([promo(1)]);search('hotel madrid reserva');
  await askNotes('¿en qué hotel estoy en Madrid? mostrame la reserva');
  const paths=seen[0]!.notes!.map(n=>n.path);
  expect(paths).toContain('Europa/Paises/Madrid/Hotel Demo');expect(paths).not.toContain('Europa/01 Pasajes');
});
it('an archived ticket note does not enter',async()=>{
  files=vault({[`${pasajeCba}.md`]:'---\nestado: archivado\n---\n# Córdoba - Madrid\nSalida 14:05\n'});setMails([promo(1)]);
  await askNotes(Q);
  expect(seen[0]!.notes!.map(n=>n.path)).not.toContain(pasajeCba);
});
it('not a trip question: findTrip is not called; a failing findTrip leaves the mail answer without error',async()=>{
  files=vault();setMails([promo(1)]);let calls1=0;
  await askNotes('¿Cuándo vence la cuota del club? Mostrame la fecha',{findTrip:async()=>{calls1++;return {results:[],partial:false};}});
  expect(calls1).toBe(0);
  seen=[];reply='Son publicidad.';
  const out=await askNotes(Q,{findTrip:async()=>{throw new Error('boom');}});
  expect(seen[0]!.notes).toBeUndefined();expect(out.startsWith('Son publicidad.')).toBe(true);expect(out).not.toMatch(/boom|error/i);
});
it('fallback without AI names the ticket note first',async()=>{
  files=vault();setMails([promo(1)]);reply=new Error('llm_provider_error');
  const out=await askNotes(Q);
  expect(out).toContain(`Notas que pueden servir: ${pasajeCba}`);
});
it('findTrip reads the tree once per call',async()=>{
  files=vault();treeReads=0;
  const found=await asUser(adapter(db),ownerA,c=>notes.findTrip(c,ctx,{...travelNoteSearch(Q,'Argentina Madrid reserva'),today:'2026-12-23'}));
  expect(found.results[0]!.path).toBe(pasajeCba);
  expect(treeReads).toBe(1);
});
it('travelNoteSearch cases',()=>{
  expect(travelNoteSearch(Q,'Argentina Madrid reserva')).toEqual({topic:'vuelos',places:['argentina','madrid'],query:'vuelos argentina madrid'});
  expect(travelNoteSearch('¿a qué hora sale mi vuelo?','vuelo').places).toEqual([]);
  expect(travelNoteSearch('¿cuándo llego a Berlín?','').places).toEqual(['berlin']);
  expect(travelNoteSearch('¿a qué hora sale mi vuelo?','from:aerolinea subject:"reserva" newer_than:30d').places).toEqual([]);
});
