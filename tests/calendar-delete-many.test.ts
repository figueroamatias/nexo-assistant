import { afterAll,beforeAll,beforeEach,expect,it,vi } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { adapter,migrate,seed,ownerA } from './helpers/database.js';
import { asUser } from '../src/providers/database.js';
import { CalendarOAuth,calendarScope } from '../src/calendar/oauth.js';
import { CalendarService } from '../src/calendar/service.js';
import { GoogleHttp } from '../src/calendar/http.js';
import { titleMatches } from '../src/calendar/bulk-delete.js';
import { ConversationEngine } from '../src/assistant/conversation.js';
import type { AssistantContext,Interpretation,LlmPort } from '../src/assistant/contracts.js';

// Simulated Google only: no network, no real accounts, no real messages.
const FAC='fac@group.calendar.google.com',FAM='fam@group.calendar.google.com';
const NOW=new Date('2026-12-03T15:00:00Z');  // 12:00 in Córdoba (UTC-3)
const options={clientId:'test-client',clientSecret:'fake-client-secret',redirectUri:'http://localhost:3000/oauth/calendar/callback',encryptionKey:Buffer.alloc(32,7).toString('base64')};
const json=(body:unknown,status=200)=>new Response(JSON.stringify(body),{status,headers:{'content-type':'application/json'}});
type Ev=Record<string,any>;  // eslint-disable-line @typescript-eslint/no-explicit-any
let db:PGlite;let a:AssistantContext;let cals:Record<string,Map<string,Ev>>;let calls:Array<{method:string;cal:string;id?:string;search:URLSearchParams;ifMatch?:string}>;
let hook:((c:{method:string;cal:string;id?:string})=>Response|undefined)|undefined;let pageSize:number;let seq:number;let queue:Interpretation[];
const llm:LlmPort={interpret:async()=>{const next=queue.shift();if(!next)throw new Error('no_more_interpretations');return next;}};
const fetcher:typeof fetch=async(input,init={})=>{
  const url=new URL(String(input));
  if(url.hostname==='oauth2.googleapis.com')return json({access_token:'fake-access-A',refresh_token:'fake-refresh-A',token_type:'Bearer',expires_in:3600,scope:calendarScope});
  const m=/^\/calendar\/v3\/calendars\/([^/]+)\/events(?:\/(.+))?$/.exec(url.pathname)!;
  const cal=decodeURIComponent(m[1]!),id=m[2]?decodeURIComponent(m[2]):undefined,method=init.method??'GET';
  const headers=init.headers as Record<string,string>;
  calls.push({method,cal,...(id?{id}:{}),search:url.searchParams,...(headers['if-match']?{ifMatch:headers['if-match']}:{})});
  const forced=hook?.({method,cal,...(id?{id}:{})});if(forced)return forced;
  const store=cals[cal];if(!store)return json({},404);
  if(!id) {
    const min=Date.parse(url.searchParams.get('timeMin')!),max=Date.parse(url.searchParams.get('timeMax')!);
    const at=(p:Ev|undefined,end:boolean)=>p?.date?Date.parse(p.date+'T00:00:00-03:00')+(end?0:0):Date.parse(p?.dateTime);
    const all=[...store.values()].filter(e=>!e.recurrence&&at(e.end,true)>min&&at(e.start,false)<max).sort((x,y)=>at(x.start,false)-at(y.start,false));
    const from=Number(url.searchParams.get('pageToken')??0),slice=all.slice(from,from+pageSize);
    return json({items:slice,...(from+pageSize<all.length?{nextPageToken:String(from+pageSize)}:{})});
  }
  const event=store.get(id);
  if(method==='GET')return event?json(event):json({},404);
  if(method==='DELETE') {
    if(!event)return json({},404);
    if(headers['if-match']!==event.etag)return json({},412);
    store.delete(id);
    // Like Google: deleting one occurrence changes the etag of its whole series.
    if(event.recurringEventId)for(const other of store.values())if(other.recurringEventId===event.recurringEventId||other.id===event.recurringEventId)other.etag=`"s-${seq++}"`;
    return new Response(null,{status:204});
  }
  return json({},400);
};
const add=(cal:string,id:string,summary:string,start:string,end:string,extra:Ev={})=>{
  const timed=start.includes('T');
  cals[cal]!.set(id,{id,summary,etag:`"e-${id}-${seq++}"`,start:timed?{dateTime:start}:{date:start},end:timed?{dateTime:end}:{date:end},...extra});
};
const day=(n:number)=>`2026-12-${String(n).padStart(2,'0')}`;
const timed=(n:number,h='10')=>[`${day(n)}T${h.padStart(2,'0')}:00:00-03:00`,`${day(n)}T${String(Number(h)+1).padStart(2,'0')}:00:00-03:00`] as const;
const draftMany=(fields:Record<string,string>):Interpretation=>({kind:'draft',draft:{type:'calendar.delete_many',fields}});
let n=0;const message=(text:string)=>({id:`m${n++}`,text,kind:'text' as const,receivedAt:NOW});
const deletes=()=>calls.filter(c=>c.method==='DELETE');
const left=(cal='primary')=>[...cals[cal]!.keys()].sort();
let calendar:CalendarService;let engine:ConversationEngine;
const say=(text:string,...next:Interpretation[])=>{queue.push(...next);return engine.respond(a,message(text));};
const ask=(fields:Record<string,string>)=>say('eliminame todos los eventos de trabajo',draftMany(fields));
const stored=async()=>(await db.query<{reply_text:string|null}>('SELECT reply_text FROM nexo.assistant_turns')).rows.map(r=>r.reply_text??'').join('\n');

beforeAll(async()=>{
  db=new PGlite();await migrate(db);await seed(db);
  await db.exec(`INSERT INTO nexo.usage_budgets(owner_id,metric,unit,limit_amount) SELECT owner_id,'llm_tokens','tokens',100000 FROM (VALUES(NULL::uuid),('${ownerA}'::uuid)) owners(owner_id)`);
  const row=(await db.query<{owner_id:string;id:string;identity_id:string}>('INSERT INTO nexo.conversations(owner_id,identity_id) SELECT owner_id,id FROM nexo.channel_identities RETURNING owner_id,id,identity_id')).rows.find(r=>r.owner_id===ownerA)!;
  a={userId:ownerA,conversationId:row.id,identityId:row.identity_id};
});
afterAll(async()=>{await db.close();});
beforeEach(async()=>{
  calls=[];hook=undefined;pageSize=250;seq=0;queue=[];
  cals={primary:new Map(),[FAC]:new Map(),[FAM]:new Map()};
  const oauth=new CalendarOAuth(adapter(db),options,new GoogleHttp(fetcher,async()=>{}));
  calendar=new CalendarService(oauth,[{name:'Facultad',id:FAC,timedAlwaysBusy:true},{name:'Familia',id:FAM,timedAlwaysBusy:false}],['Facultad'],()=>NOW);
  engine=new ConversationEngine(adapter(db),llm,calendar,{llmBudgetTokens:100,now:()=>NOW});
  await db.exec(`RESET ROLE; DELETE FROM nexo.calendar_events; DELETE FROM nexo.calendar_connections; DELETE FROM nexo.assistant_operations; DELETE FROM nexo.assistant_turns; DELETE FROM nexo.usage_reservations; UPDATE nexo.usage_budgets SET allocated_amount=0; UPDATE nexo.assistant_settings SET timezone='America/Argentina/Cordoba'; SET ROLE nexo_runtime`);
  await asUser(adapter(db),ownerA,c=>c.query('INSERT INTO nexo.calendar_connections(owner_id,credentials,expires_at) VALUES($1,$2,$3)',[ownerA,oauth.cipher.encrypt(ownerA,{access:'fake-access-A',refresh:'fake-refresh-A'}),new Date(Date.now()+3600000)]));
});

it('matches whole titles with simple plurals, never substrings',()=>{
  expect(titleMatches('Trabajo','trabajos')).toBe(true);expect(titleMatches('TRABAJOS','Trabajo')).toBe(true);
  expect(titleMatches('Exámenes','examen')).toBe(true);expect(titleMatches('  trabajo  ','TRABAJO')).toBe(true);
  expect(titleMatches('Trabajo final','trabajo')).toBe(false);expect(titleMatches('Reunión de trabajo','trabajo')).toBe(false);
  expect(titleMatches('Trabajar','trabajo')).toBe(false);expect(titleMatches('Trabajo','')).toBe(false);
});
it('includes the end day (14), excludes the 15th in Córdoba time, all-day events by local date, no start means from now',async()=>{
  add('primary','e-before-now','Trabajo',...timed(3,'09'));       // already started today: untouched
  add('primary','e-today','Trabajo',...timed(3,'18'));
  add('primary','e-14','Trabajo',...timed(14,'23'));              // 23:00 local the 14th = 02:00Z the 15th
  add('primary','e-14-allday','Trabajo','2026-12-14','2026-12-15');
  add('primary','e-15','Trabajo',`${day(15)}T00:00:00-03:00`,`${day(15)}T01:00:00-03:00`);  // 03:00Z the 15th, local 15th
  const preview=await ask({title:'trabajo',end:day(14)});
  expect(preview).toContain('3 eventos');expect(preview).toContain('hasta el 14/12 (desde ahora)');expect(preview).toContain('Principal');
  expect(preview).toContain('todo el día');expect(preview).not.toMatch(/e-today|e-14|e-15/);
  expect(deletes()).toHaveLength(0);
  const done=await say('sí');expect(done).toContain('Eliminé 3 eventos');
  expect(left()).toEqual(['e-15','e-before-now']);
});
it('uses an explicit start day from local midnight',async()=>{
  add('primary','e-old','Trabajo',...timed(1,'09'));add('primary','e-new','Trabajo',...timed(5,'09'));
  const preview=await ask({title:'Trabajo',start:day(3),end:day(14)});expect(preview).toContain('del 03/12 al 14/12');
  await say('sí');expect(left()).toEqual(['e-old']);
});
it('without an end it asks until when and never searches or deletes, not even on «sí»',async()=>{
  add('primary','e1','Trabajo',...timed(5));
  const q=await ask({title:'trabajo'});expect(q).toContain('¿Hasta cuándo');expect(calls).toHaveLength(0);
  expect(await say('sí')).toContain('¿Hasta cuándo');expect(deletes()).toHaveLength(0);expect(left()).toEqual(['e1']);
  // answering the question builds the real preview
  const preview=await say('hasta el 10',{kind:'correct',fields:{end:day(10)}});expect(preview).toContain('1 evento «trabajo»');
  await say('sí');expect(left()).toEqual([]);
});
it('does not match similar titles; singular and plural do match',async()=>{
  add('primary','x1','Trabajo final',...timed(5));add('primary','x2','Reunión de trabajo',...timed(5));add('primary','x3','Trabajar',...timed(5));add('primary','x4','Trabajo práctico',...timed(5));
  add('primary','ok1','Trabajos',...timed(6));add('primary','ok2','TRABAJO',...timed(7));
  const preview=await ask({title:'trabajo',end:day(14)});expect(preview).toContain('2 eventos');expect(preview).not.toContain('Trabajo final');
  await say('sí');expect(left()).toEqual(['x1','x2','x3','x4']);
});
it('says so when nothing matches, and deletes nothing',async()=>{
  add('primary','x1','Trabajo final',...timed(5));
  expect(await ask({title:'trabajo',end:day(14)})).toContain('No encontré eventos');
  expect(await say('sí')).toContain('No tengo nada pendiente');expect(deletes()).toHaveLength(0);
});
it('series: only occurrences inside the range, by occurrence ID, never the master',async()=>{
  add('primary','serie','Trabajo',...timed(1),{recurrence:['RRULE:FREQ=WEEKLY']});
  add('primary','serie_20261208','Trabajo',...timed(8),{recurringEventId:'serie'});
  add('primary','serie_20261215','Trabajo',...timed(15),{recurringEventId:'serie'});   // outside the range
  add('primary','serie_20261222','Trabajo',...timed(22),{recurringEventId:'serie'});
  const preview=await ask({title:'trabajo',end:day(14)});expect(preview).toContain('1 evento');expect(preview).toContain('solo estas ocurrencias');
  await say('sí');
  expect(left()).toEqual(['serie','serie_20261215','serie_20261222']);
  expect(deletes().map(c=>c.id)).toEqual(['serie_20261208']);expect(calls.some(c=>c.id==='serie')).toBe(false);
});
it('searches Principal and writable calendars, never Familia',async()=>{
  add('primary','p1','Trabajo',...timed(5));add(FAC,'f1','Trabajo',...timed(6));add(FAM,'fam1','Trabajo',...timed(7));
  const preview=await ask({title:'trabajo',end:day(14)});expect(preview).toContain('2 eventos');expect(preview).toContain('Facultad');expect(preview).not.toContain('Familia');
  await say('sí');expect(left()).toEqual([]);expect(left(FAC)).toEqual([]);expect(left(FAM)).toEqual(['fam1']);
  expect(calls.some(c=>c.cal===FAM)).toBe(false);
});
it('more than 30 events: no proposal, nothing deleted, «sí» has nothing to confirm',async()=>{
  for(let i=0;i<31;i++)add('primary',`m${i}`,'Trabajo',...timed(4+(i%10),String(8+Math.floor(i/10))));
  const reply=await ask({title:'trabajo',end:day(14)});expect(reply).toContain('más de 30');
  expect(await say('sí')).toContain('No tengo nada pendiente');expect(deletes()).toHaveLength(0);expect(left()).toHaveLength(31);
});
it('exactly 30 events across several pages fit in one proposal and are all deleted',async()=>{
  pageSize=7;for(let i=0;i<30;i++)add('primary',`m${i}`,'Trabajo',...timed(4+(i%10),String(8+Math.floor(i/10))));
  const preview=await ask({title:'trabajo',end:day(14)});expect(preview).toContain('30 eventos');
  expect(calls.filter(c=>c.cal==='primary'&&c.method==='GET'&&!c.id).length).toBe(5);  // paginated
  await say('sí');expect(left()).toEqual([]);expect(deletes()).toHaveLength(30);
});
it('cancel deletes nothing and a later «sí» has nothing to confirm',async()=>{
  add('primary','e1','Trabajo',...timed(5));await ask({title:'trabajo',end:day(14)});
  expect(await say('cancelar')).toContain('cancelé');expect(await say('sí')).toContain('No tengo nada pendiente');
  expect(deletes()).toHaveLength(0);expect(left()).toEqual(['e1']);
});
it('a duplicate «sí» or a replayed message deletes once',async()=>{
  add('primary','e1','Trabajo',...timed(5));add('primary','e2','Trabajo',...timed(6));await ask({title:'trabajo',end:day(14)});
  const yes=message('sí');const first=await engine.respond(a,yes);expect(first).toContain('Eliminé 2 eventos');
  expect(await engine.respond(a,yes)).toBe(first);
  expect(await say('sí')).toContain('No tengo nada pendiente');
  expect(deletes()).toHaveLength(2);
});
it('an event changed after the preview is skipped and reported; the others are deleted; a new event is untouched',async()=>{
  add('primary','e1','Trabajo',...timed(5));add('primary','e2','Trabajo',...timed(6));add('primary','e3','Trabajo',...timed(7));
  await ask({title:'trabajo',end:day(14)});
  cals.primary!.get('e2')!.etag='"changed"';cals.primary!.get('e2')!.summary='Trabajo movido';
  add('primary','late','Trabajo',...timed(8));  // created after the preview: not in the confirmed list
  const done=await say('sí');expect(done).toContain('Eliminé 2 de 3');expect(done).toContain('cambió desde la vista previa');
  expect(left()).toEqual(['e2','late']);expect(deletes().map(c=>c.id)).toEqual(['e1','e3']);
  expect(deletes().map(c=>c.ifMatch).every(v=>v?.startsWith('"e-')))
    .toBe(true);
});
it('404 and 410 mean already gone, not a failure',async()=>{
  add('primary','e1','Trabajo',...timed(5));add('primary','e2','Trabajo',...timed(6));add('primary','e3','Trabajo',...timed(7));
  await ask({title:'trabajo',end:day(14)});
  hook=c=>c.id==='e1'&&c.method==='GET'?json({},404):c.id==='e2'&&c.method==='DELETE'?json({},410):undefined;
  const done=await say('sí');expect(done).toContain('Eliminé 1 evento (2 ya no estaban)');expect(done).not.toContain('No se pudo');
  expect(deletes().map(c=>c.id)).toEqual(['e2','e3']);  // e1 was never deleted: it was already gone
});
it('partial failure reports deleted, not deleted and uncertain, never IDs, and does not repeat',async()=>{
  for(const [i,id] of ['e1','e2','e3','e4'].entries())add('primary',id,'Trabajo',...timed(5+i));
  await ask({title:'trabajo',end:day(14)});
  hook=c=>c.method==='DELETE'?(c.id==='e2'?new Response(null,{status:500}):c.id==='e3'?json({},400):undefined):undefined;
  const done=await say('sí');
  expect(done).toContain('Eliminé 2 de 4');expect(done).toContain('No borré:');expect(done).toContain('No puedo confirmar si se borraron');
  expect(done).not.toMatch(/\be[1-4]\b/);expect(left()).toEqual(['e2','e3']);
  hook=undefined;const before=deletes().length;expect(await say('sí')).toContain('No tengo nada pendiente');expect(deletes()).toHaveLength(before);
});
it('a network failure on DELETE is uncertain and a permission failure stops the rest',async()=>{
  for(const [i,id] of ['e1','e2','e3'].entries())add('primary',id,'Trabajo',...timed(5+i));
  await ask({title:'trabajo',end:day(14)});
  hook=c=>c.method==='DELETE'&&c.id==='e1'?(()=>{throw new TypeError('network');})() as never:c.method==='DELETE'&&c.id==='e2'?json({},403):undefined;
  const done=await say('sí');expect(done).toContain('No puedo confirmar');expect(done).toContain('No borré:');
  expect(deletes().map(c=>c.id)).toEqual(['e1','e2']);expect(left()).toEqual(['e1','e2','e3']);
});
it('preview, history and replies carry no event IDs or etags',async()=>{
  add('primary','SECRETID123','Trabajo',...timed(5));add(FAC,'FACID456','Trabajo',...timed(6));
  const preview=await ask({title:'trabajo',end:day(14)});const done=await say('sí');
  for(const text of [preview,done,await stored()]) {expect(text).not.toMatch(/SECRETID123|FACID456|e-SECRET|etag|ref evento|calendar\.google|group\.calendar/i);}
});
it('a correction builds a new preview: the old list can never be confirmed',async()=>{
  add('primary','e1','Trabajo',...timed(5));add('primary','e2','Trabajo',...timed(12));
  expect(await ask({title:'trabajo',end:day(14)})).toContain('2 eventos');
  const second=await say('mejor hasta el 8',{kind:'correct',fields:{end:day(8)}});expect(second).toContain('1 evento');expect(second).toContain('hasta el 08/12');
  await say('sí');expect(left()).toEqual(['e2']);
});
it('a correction that no longer fits drops the old proposal',async()=>{
  for(let i=0;i<31;i++)add('primary',`m${i}`,'Trabajo',...timed(4+(i%10),String(8+Math.floor(i/10))));
  add('primary','far','Trabajo',...timed(5,'20'));
  expect(await ask({title:'trabajo',end:day(5)})).toContain('8 eventos');
  const reply=await say('mejor hasta el 14',{kind:'correct',fields:{end:day(14)}});expect(reply).toContain('más de 30');
  expect(await say('sí')).toContain('No tengo nada pendiente');expect(deletes()).toHaveLength(0);
});
it('rejects ranges over 92 days and an end before the start',async()=>{
  add('primary','e1','Trabajo',...timed(5));
  expect(await ask({title:'trabajo',start:day(3),end:'2027-03-30'})).toContain('92 días');
  expect(await ask({title:'trabajo',start:day(10),end:day(5)})).toContain('fechas');
  expect(calls.filter(c=>!c.id)).toHaveLength(0);
});
it('a failed read of one calendar aborts the proposal instead of listing a partial result',async()=>{
  add('primary','e1','Trabajo',...timed(5));
  hook=c=>c.cal===FAC?json({},500):undefined;
  const reply=await ask({title:'trabajo',end:day(14)});expect(reply).not.toContain('Preparé');expect(deletes()).toHaveLength(0);
});
it('a model-supplied event ID or foreign field never reaches the draft',async()=>{
  add('primary','e1','Trabajo',...timed(5));
  expect(await ask({title:'trabajo',end:day(14),eventId:'e1'})).toContain('inválidos');expect(deletes()).toHaveLength(0);
});

// Parts A and B together: the live chat of 2026-12-03.
const agendaIntent:Interpretation={kind:'agenda',periodo:{tipo:'fechas',desde:'2026-12-03',hasta:'2026-12-14'},tipos:[],destino:'calendar',certeza:'baja'};
const phrases=['Elimíname todos los eventos de trabajo hasta el lunes 14 de diciembre, cuando vuelve Martin',
  'No, quiero eliminar los eventos llamados trabajos. Todos los que se llamen así hasta la fecha 14 de diciembre',
  'Elimina los eventos del calendario llamado trabajo, desde hoy hasta el 14 de diciembre'];
it.each(phrases)('live chat: an agenda answer deletes nothing, then the request previews and deletes only up to the 14th («%s»)',async phrase=>{
  for(const d of [4,14,15])add('primary',`w${d}`,'Trabajo',...timed(d));
  const net=await say(phrase,agendaIntent);
  expect(net).toContain('No borré nada');expect(net).not.toContain('Entendí que querés ver la agenda');
  expect(await say('sí')).toContain('No tengo nada pendiente');
  expect(deletes()).toHaveLength(0);
  const preview=await say(phrase,draftMany({title:'trabajo',end:'2026-12-14'}));
  expect(preview).toContain('eliminar 2 eventos');expect(deletes()).toHaveLength(0);
  await say('sí');
  expect(left()).toEqual(['w15']);expect(deletes()).toHaveLength(2);
});
it('live chat: «No» declines an agenda question and leaves nothing to confirm',async()=>{
  expect((await say('qué tengo del 3 al 14',agendaIntent))).toContain('Entendí que querés ver la agenda');
  expect(await say('No')).toContain('Aclarame');
  expect(await say('sí')).toContain('No tengo nada pendiente');
});

it('Google down: stops after three errors in a row, and the rest is reported as not deleted (read and delete)',async()=>{
  for(let d=4;d<=10;d++)add('primary',`w${d}`,'Trabajo',...timed(d));
  await ask({title:'trabajo',end:day(14)});calls=[];
  hook=c=>c.method==='GET'&&c.id?json({},503):undefined;
  const reply=await say('sí');
  expect(new Set(calls.map(c=>c.id)).size).toBe(3);expect(deletes()).toHaveLength(0);expect(left()).toHaveLength(7);
  expect(reply).toContain('Eliminé 0 de 7');expect(reply).toContain('No borré:');expect(reply).not.toContain('siguen en tu agenda');
  hook=undefined;await ask({title:'trabajo',end:day(14)});calls=[];
  hook=c=>c.method==='DELETE'?json({},503):undefined;
  const second=await say('sí');
  expect(new Set(deletes().map(c=>c.id)).size).toBe(3);expect(second).toContain('No puedo confirmar');expect(second).toContain('No borré:');
});
it('a database error in the local copy never changes what is reported',async()=>{
  for(const d of [4,5,6])add('primary',`w${d}`,'Trabajo',...timed(d));
  await ask({title:'trabajo',end:day(14)});
  const spy=vi.spyOn(calendar as unknown as {cache:(...args:unknown[])=>Promise<void>},'cache').mockImplementation(async(...args)=>{await (args[0] as {query:(q:string)=>Promise<unknown>}).query('SELECT 1/0');});
  const reply=await say('sí');spy.mockRestore();
  expect(reply).toContain('Eliminé 3 eventos.');expect(reply).not.toContain('No puedo confirmar');expect(left()).toEqual([]);
  expect((await asUser(adapter(db),ownerA,c=>c.query("SELECT status FROM nexo.assistant_operations"))).rows.map(r=>r.status)).toEqual(['succeeded']);
  expect(await say('sí')).toContain('No tengo nada pendiente');
});

// Live 2026-12-03: 8 occurrences of one series, only the first was deleted because Google changed the etag of the rest.
const series=(id='serie')=>{add('primary',id,'Trabajo',...timed(1),{recurrence:['RRULE:FREQ=DAILY']});for(const d of [3,4,7,8,9,10,11,14,15])add('primary',`${id}_${d}`,'Trabajo',...timed(d,'18'),{recurringEventId:id});};
it('series: deletes the 8 shown occurrences although each delete changes the etag of the rest',async()=>{
  series();expect(await ask({title:'trabajo',end:day(14)})).toContain('8 eventos');
  expect(await say('sí')).toBe('Eliminé 8 eventos.');
  expect(left()).toEqual(['serie','serie_15']);expect(deletes().some(c=>c.id==='serie')).toBe(false);
});
it('series: an occurrence really changed during the run is skipped, whatever changed',async()=>{
  series();await ask({title:'trabajo',end:day(14)});
  const edit:Record<string,Ev>={serie_7:{summary:'Reunión'},serie_8:{start:{dateTime:timed(8,'17')[0]}},serie_9:{end:{dateTime:timed(9,'20')[1]}},serie_10:{recurringEventId:'otra'}};
  hook=c=>{if(c.method==='DELETE'&&c.id==='serie_4')for(const [id,change] of Object.entries(edit))Object.assign(cals.primary!.get(id)!,change,{etag:'"edited"'});return undefined;};
  expect(await say('sí')).toContain('Eliminé 4 de 8');
  expect(left()).toEqual(['serie','serie_10','serie_15','serie_7','serie_8','serie_9']);
});
it('series: a change before the first delete is never accepted, not even with the same content',async()=>{
  series();await ask({title:'trabajo',end:day(14)});
  for(const e of cals.primary!.values())e.etag='"outside"';
  expect(await say('sí')).toContain('Eliminé 0 de 8');expect(deletes()).toHaveLength(0);
});
it('another series and a single event stay strict while a series is being deleted',async()=>{
  series();add('primary','solo','Trabajo',...timed(5));add('primary','otra_6','Trabajo',...timed(6),{recurringEventId:'otra'});
  await ask({title:'trabajo',end:day(14)});
  for(const id of ['solo','otra_6'])cals.primary!.get(id)!.etag='"outside"';
  expect(await say('sí')).toContain('Eliminé 8 de 10');expect(left()).toEqual(['otra_6','serie','serie_15','solo']);
});
it('series: a 412 from a late etag is read again and retried, with a limit',async()=>{
  series();await ask({title:'trabajo',end:day(14)});let late=1;
  hook=c=>c.method==='DELETE'&&c.id==='serie_7'&&late-->0?json({},412):undefined;
  expect(await say('sí')).toBe('Eliminé 8 eventos.');
  hook=undefined;cals.primary!.clear();series();await ask({title:'trabajo',end:day(14)});calls=[];
  hook=c=>c.method==='DELETE'&&c.id==='serie_7'?json({},412):undefined;
  expect(await say('sí')).toContain('Eliminé 7 de 8');expect(deletes().filter(c=>c.id==='serie_7')).toHaveLength(3);
});
it('series: the same time written with another offset is the same event',async()=>{
  series();await ask({title:'trabajo',end:day(14)});
  hook=c=>{if(c.method==='DELETE'&&c.id==='serie_3')for(const e of cals.primary!.values())if(e.recurringEventId)for(const p of [e.start,e.end])p.dateTime=new Date(p.dateTime).toISOString();return undefined;};
  expect(await say('sí')).toBe('Eliminé 8 eventos.');
});
