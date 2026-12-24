import { afterAll,beforeAll,beforeEach,expect,it } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { adapter,migrate,seed,ownerA } from './helpers/database.js';
import { asUser } from '../src/providers/database.js';
import { CalendarOAuth,calendarScope } from '../src/calendar/oauth.js';
import { CalendarService } from '../src/calendar/service.js';
import { GoogleHttp } from '../src/calendar/http.js';
import { ConversationEngine } from '../src/assistant/conversation.js';
import { eventKindEvidence } from '../src/assistant/agenda.js';
import { interpretationSchema } from '../src/assistant/gemini.js';
import type { ActionDraft,AssistantContext,Interpretation,LlmInput,LlmPort } from '../src/assistant/contracts.js';

// T-051. Simulated Google only: no network, no real accounts, no real messages.
const FAC='fac@group.calendar.google.com',FAM='fam@group.calendar.google.com';
const NOW=new Date('2026-12-04T20:18:00Z');  // 17:18 in Córdoba
const options={clientId:'test-client',clientSecret:'fake-client-secret',redirectUri:'http://localhost:3000/oauth/calendar/callback',encryptionKey:Buffer.alloc(32,7).toString('base64')};
const json=(body:unknown,status=200)=>new Response(JSON.stringify(body),{status,headers:{'content-type':'application/json'}});
type Ev=Record<string,any>;  // eslint-disable-line @typescript-eslint/no-explicit-any
let db:PGlite;let a:AssistantContext;let cals:Record<string,Map<string,Ev>>;let calls:Array<{method:string;cal:string;id?:string}>;
let hook:((c:{method:string;cal:string;id?:string;body?:Ev})=>Response|undefined)|undefined;let queue:Interpretation[];let inputs:LlmInput[];
const llm:LlmPort={interpret:async input=>{inputs.push(input);const next=queue.shift();if(!next)throw new Error('no_more_interpretations');return next;}};
const fetcher:typeof fetch=async(input,init={})=>{
  const url=new URL(String(input));
  if(url.hostname==='oauth2.googleapis.com')return json({access_token:'fake-access-A',refresh_token:'fake-refresh-A',token_type:'Bearer',expires_in:3600,scope:calendarScope});
  const m=/^\/calendar\/v3\/calendars\/([^/]+)\/events(?:\/(.+))?$/.exec(url.pathname)!;
  const cal=decodeURIComponent(m[1]!),id=m[2]?decodeURIComponent(m[2]):undefined,method=init.method??'GET';
  const body=init.body?JSON.parse(String(init.body)) as Ev:undefined;
  calls.push({method,cal,...(id?{id}:{})});
  const forced=hook?.({method,cal,...(id?{id}:{}),...(body?{body}:{})});if(forced)return forced;
  const store=cals[cal];if(!store)return json({},404);
  if(method==='POST') {
    if(store.has(body!.id))return json({},409);
    const event={...body,etag:`"e-${body!.id}"`,status:'confirmed'};store.set(body!.id,event);return json(event);
  }
  if(method==='GET'&&id){const event=store.get(id);return event?json(event):json({},404);}
  if(method==='GET')return json({items:[...store.values()]});
  return json({},400);
};
const at=(day:string,h:string)=>`2027-02-${day}T${h}:00:00-03:00`;
const ev=(title:string,day:string,h:string,extra:Record<string,string>={}):ActionDraft=>({type:'calendar.create',fields:{title,start:at(day,h),end:at(day,String(Number(h)+1).padStart(2,'0')),kind:'final',kindEvidence:'final',...extra}});
const list=()=>[ev('Final de Base de Datos 2','10','14'),ev('Final de Base de Datos 2','17','14'),ev('Final de Base de Datos 1','10','14'),ev('Final de Base de Datos 1','24','14'),
  ev('Final de Modelos y Simulación','02','12'),ev('Final de Modelos y Simulación','16','12'),ev('Final de Org de Compu','02','15'),ev('Final de Org de Compu','15','15')];
const LIVE='Agregame las siguentes fecha de los finales:\nBase de Datos 2 el 10 de febrero de 2027 a las 14:00\nBase de Datos 2 el 17 de febrero de 2027 a las 14:00\nBase de Datos 1 el 10 de febrero de 2027 a las 14:00\nBase de Datos 1 el 24 de febrero de 2027 a las 14:00\nModelos y Sim el 2 de febrero de 2027 a las 12:00\nModelos y Sim el 16 de febrero de 2027 a las 12:00\nOrg de Compu el 2 de febrero de 2027 a las 15:00\n\nAgrega todos estos eventos, mostrame en un solo mensaje la configuracion de cada evento y apruebo todo de una\nOrg de Compu el 15 de febrero de 2027 a las 15:00';
let n=0;const message=(text:string)=>({id:`m${n++}`,text,kind:'text' as const,receivedAt:NOW});
let engine:ConversationEngine;
const say=(text:string,...next:Interpretation[])=>{queue.push(...next);return engine.respond(a,message(text));};
const posts=()=>calls.filter(c=>c.method==='POST');
const all=(cal:string)=>[...cals[cal]!.values()];

beforeAll(async()=>{
  db=new PGlite();await migrate(db);await seed(db);
  await db.exec(`INSERT INTO nexo.usage_budgets(owner_id,metric,unit,limit_amount) SELECT owner_id,'llm_tokens','tokens',100000 FROM (VALUES(NULL::uuid),('${ownerA}'::uuid)) owners(owner_id)`);
  const row=(await db.query<{owner_id:string;id:string;identity_id:string}>('INSERT INTO nexo.conversations(owner_id,identity_id) SELECT owner_id,id FROM nexo.channel_identities RETURNING owner_id,id,identity_id')).rows.find(r=>r.owner_id===ownerA)!;
  a={userId:ownerA,conversationId:row.id,identityId:row.identity_id};
});
afterAll(async()=>{await db.close();});
beforeEach(async()=>{
  calls=[];hook=undefined;queue=[];inputs=[];
  cals={primary:new Map(),[FAC]:new Map(),[FAM]:new Map()};
  const oauth=new CalendarOAuth(adapter(db),options,new GoogleHttp(fetcher,async()=>{}));
  const calendar=new CalendarService(oauth,[{name:'Facultad',id:FAC,timedAlwaysBusy:true},{name:'Familia',id:FAM,timedAlwaysBusy:false}],['Facultad'],()=>NOW);
  engine=new ConversationEngine(adapter(db),llm,calendar,{llmBudgetTokens:100,now:()=>NOW});
  await db.exec(`RESET ROLE; DELETE FROM nexo.calendar_events; DELETE FROM nexo.calendar_connections; DELETE FROM nexo.assistant_operations; DELETE FROM nexo.assistant_turns; DELETE FROM nexo.usage_reservations; UPDATE nexo.usage_budgets SET allocated_amount=0; UPDATE nexo.assistant_settings SET timezone='America/Argentina/Cordoba'; SET ROLE nexo_runtime`);
  await asUser(adapter(db),ownerA,c=>c.query('INSERT INTO nexo.calendar_connections(owner_id,credentials,expires_at) VALUES($1,$2,$3)',[ownerA,oauth.cipher.encrypt(ownerA,{access:'fake-access-A',refresh:'fake-refresh-A'}),new Date(Date.now()+3600000)]));
});

it('the live message: one preview with the 8 finals, typed final in Facultad, and one «sí» creates all of them',async()=>{
  const preview=await say(LIVE,{kind:'drafts',drafts:list()});
  expect(preview).toContain('crear 8 eventos');
  for(const i of [1,2,3,4,5,6,7,8])expect(preview).toMatch(new RegExp(`^${i}\\. Final de`,'m'));
  expect(preview).toContain('10/02/2027, 14:00 a 15:00');expect(preview).toContain('15/02/2027, 15:00 a 16:00');
  expect(preview).not.toContain('no vi');expect(preview.match(/Facultad/g)).toHaveLength(8);
  expect(preview).toContain('¿Los creo todos?');expect(posts()).toHaveLength(0);
  const done=await say('sí');
  expect(done).toContain('Creé los 8 eventos');expect(all(FAC)).toHaveLength(8);expect(all('primary')).toHaveLength(0);
  expect(new Set(all(FAC).map(e=>e.id)).size).toBe(8);
  expect(all(FAC).map(e=>e.start.dateTime).sort()[0]).toBe(at('02','12'));
  expect(await say('sí')).toContain('No tengo nada pendiente');expect(posts()).toHaveLength(8);
});
it('«finales» is evidence for a final even when the model quotes «final»; exclusions stay',()=>{
  expect(eventKindEvidence(LIVE,'final','final')).toBe('finales');
  expect(eventKindEvidence(LIVE,'final','cita que no está')).toBe('finales');
  expect(eventKindEvidence('agendá algo al final del mes','final','final')).toBeUndefined();
  expect(eventKindEvidence('no es un final, es una reunión','final','final')).toBeUndefined();
  expect(eventKindEvidence('agendá reunión de Física','final','final')).toBeUndefined();
});
it('the schema takes 2 to 15 drafts',()=>{
  expect(interpretationSchema.safeParse({kind:'drafts',drafts:list()}).success).toBe(true);
  expect(interpretationSchema.safeParse({kind:'drafts',drafts:[list()[0]]}).success).toBe(false);
  expect(interpretationSchema.safeParse({kind:'drafts',drafts:Array.from({length:16},()=>list()[0])}).success).toBe(false);
});
it('a final without hour: one question for the list, and «sí» creates nothing until it is answered',async()=>{
  const drafts=list().slice(0,3);drafts[1]={type:'calendar.create',fields:{title:'Final de Base de Datos 2',day:'2027-02-17',kind:'final',kindEvidence:'final'}};
  const preview=await say('agendá estos finales',{kind:'drafts',drafts});
  expect(preview).toContain('17/02/2027, sin hora');expect(preview).toContain('Antes de crearlos me falta');expect(preview).toContain('2. Final de Base de Datos 2: ¿a qué hora es?');
  expect(await say('sí')).toContain('Antes de crearlos me falta');expect(posts()).toHaveLength(0);
  const fixed=list().slice(0,3);
  const again=await say('el segundo es a las 14',{kind:'drafts',drafts:fixed});
  expect(again).toContain('¿Los creo todos?');expect(await say('sí')).toContain('Creé los 3 eventos');
});
it('a change resends the whole list: same proposal, new version, the kind validated before survives other words',async()=>{
  await say(LIVE,{kind:'drafts',drafts:list()});
  const changed=list().slice(0,7);changed[6]={...changed[6]!,fields:{...changed[6]!.fields,start:at('02','16'),end:at('02','17')}};
  for(const d of changed){delete d.fields.kindEvidence;}
  const preview=await say('sacá el último y el de Org del 2 pasalo a las 16',{kind:'drafts',drafts:changed});
  expect(preview).toContain('crear 7 eventos');expect(preview).toContain('02/02/2027, 16:00 a 17:00');expect(preview).not.toContain('no vi');
  expect((await asUser(adapter(db),ownerA,c=>c.query(`SELECT status,version FROM nexo.assistant_operations`))).rows).toEqual([{status:'pending',version:2}]);
  // the model saw the list to correct it, without internal fields
  const seen=inputs.at(-1)!.pending!;expect(seen.type).toBe('calendar.create_many');expect(seen.fields.events).toContain('Final de Org de Compu');expect(seen.fields.events).not.toMatch(/_generation|_categoryApplied/);
  expect(await say('sí')).toContain('Creé los 7 eventos');expect(all(FAC)).toHaveLength(7);
});
it('a single-field correct on a list asks which event, and changes nothing',async()=>{
  await say(LIVE,{kind:'drafts',drafts:list()});
  expect(await say('cambiá la hora a 2027-02-10T16:00:00-03:00')).toContain('qué evento de la lista');
  expect(await say('sí')).toContain('Creé los 8 eventos');
});
it('partial failure: reports created, not created and unconfirmed; never claims what it did not verify',async()=>{
  let i=0;
  hook=c=>{
    if(c.method!=='POST')return undefined;i++;
    if(i===2)return json({},400);                       // certain: not created
    if(i===3){cals[FAC]!.set(c.body!.id,{...c.body,etag:'"x"'});return json({},503);}  // 503 but it was created: verified by GET
    if(i===4)return json({},503);                       // 503 and not there: not created
    return undefined;
  };
  await say(LIVE,{kind:'drafts',drafts:list().slice(0,5)});
  const done=await say('sí');
  expect(done).toContain('Creé 3 de 5 eventos');expect(done).toContain('No creé:');expect(done).not.toContain('No puedo confirmar');
  expect(all(FAC)).toHaveLength(3);
});
it('a GET that also fails leaves the event as unconfirmed; three failures in a row stop the rest',async()=>{
  hook=c=>c.method==='POST'||c.method==='GET'?json({},503):undefined;
  await say(LIVE,{kind:'drafts',drafts:list().slice(0,5)});
  const done=await say('sí');
  expect(done).toContain('No creé ningún evento de los 5');expect(done).toContain('No puedo confirmar si se crearon');
  expect(posts()).toHaveLength(3);
});
it('a permission error stops at once',async()=>{
  hook=c=>c.method==='POST'?json({error:{errors:[{reason:'forbidden'}]}},403):undefined;
  await say(LIVE,{kind:'drafts',drafts:list().slice(0,4)});
  const done=await say('sí');expect(done).toContain('No creé ningún evento de los 4');expect(posts()).toHaveLength(1);
});
it('a retried confirmation never duplicates: the same IDs come back as 409 and are recognized as ours',async()=>{
  await say(LIVE,{kind:'drafts',drafts:list().slice(0,3)});
  const op=(await asUser(adapter(db),ownerA,c=>c.query(`SELECT id,draft,idempotency_key FROM nexo.assistant_operations WHERE status='pending'`))).rows[0] as {id:string;draft:unknown;idempotency_key:string};
  await say('sí');expect(all(FAC)).toHaveLength(3);
  // replay the execution of the same claimed operation
  await db.exec(`RESET ROLE; UPDATE nexo.assistant_operations SET status='executing' WHERE id='${op.id}'; SET ROLE nexo_runtime`);
  const oauth=new CalendarOAuth(adapter(db),options,new GoogleHttp(fetcher,async()=>{}));
  const service=new CalendarService(oauth,[{name:'Facultad',id:FAC,timedAlwaysBusy:true}],['Facultad'],()=>NOW);
  const again=await service.execute(a,op.draft as ActionDraft,op.idempotency_key);
  expect(again.text).toContain('Creé los 3 eventos');expect(all(FAC)).toHaveLength(3);
});
it('Familia is refused for the whole list, naming the event, and nothing is pending',async()=>{
  const drafts=list().slice(0,2);drafts[1]={...drafts[1]!,fields:{...drafts[1]!.fields,kind:'social',calendar:'Familia'}};delete drafts[1]!.fields.kindEvidence;
  const out=await say('agendá estos',{kind:'drafts',drafts});
  expect(out).toContain('el evento 2');expect(out).toContain('Familia');
  expect(await say('sí')).toContain('No tengo nada pendiente');expect(posts()).toHaveLength(0);
});
it('only calendar.create can come in a list',async()=>{
  const out=await say('mandá un mail y agendá',{kind:'drafts',drafts:[list()[0]!,{type:'gmail.send',fields:{to:'x@example.com',subject:'a',body:'b'}}]});
  expect(out).toContain('de a una');expect(posts()).toHaveLength(0);
});
it('a single event is unchanged',async()=>{
  const preview=await say('agendá el final de Base de Datos 2 el 10/02 a las 14',{kind:'draft',draft:list()[0]!});
  expect(preview).toContain('Preparé una propuesta para crear un evento');expect(preview).not.toContain('no vi');
  expect(await say('sí')).toContain('Creé el evento');expect(all(FAC)).toHaveLength(1);
});
it('a list too long for one message is dropped without creating anything',async()=>{
  const drafts=Array.from({length:15},(_,i)=>ev(`Final de ${'Materia muy larga '.repeat(12)}${i}`,String(10+i).padStart(2,'0'),'10'));
  const out=await say('agendá estos finales',{kind:'drafts',drafts});
  expect(out).toContain('no entra en un mensaje');expect(await say('sí')).toContain('No tengo nada pendiente');expect(posts()).toHaveLength(0);
});
