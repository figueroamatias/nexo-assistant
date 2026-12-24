import { PGlite } from '@electric-sql/pglite';
import { afterEach,beforeEach,describe,expect,it } from 'vitest';
import { adapter,migrate,ownerA,ownerB,seed } from './helpers/database.js';
import { input } from './helpers/transport.js';
import { asUser } from '../src/providers/database.js';
import { CalendarOAuth } from '../src/calendar/oauth.js';
import { GoogleHttp } from '../src/calendar/http.js';
import { CalendarService } from '../src/calendar/service.js';
import { EventRepository } from '../src/repositories/events.js';
import { ConversationEngine } from '../src/assistant/conversation.js';
import { ScriptedInterpreter } from './helpers/scripted-llm.js';
import { corpus } from './fixtures/agenda-corpus.js';
import type { ActionDraft,ActionPort,AssistantContext,Interpretation,LlmInput,LlmPort } from '../src/assistant/contracts.js';

/** Stage 9 · T-029: Calendar follow-ups of the c6d8c7d review (find, DST day ranges, new title on update, no visible id). */
let db:PGlite;
const options={clientId:'test-client',clientSecret:'fake-client-secret',redirectUri:'http://localhost:3000/oauth/calendar/callback',encryptionKey:Buffer.alloc(32,7).toString('base64')};
const json=(body:unknown,status=200)=>new Response(JSON.stringify(body),{status,headers:{'content-type':'application/json'}});
const ev=(id:string,summary:string,start:string,status='confirmed')=>({id,summary,status,etag:'"v1"',start:{dateTime:start},end:{dateTime:new Date(Date.parse(start)+3600000).toISOString()}});
let items:Array<ReturnType<typeof ev>>=[];const listed:URL[]=[];
const fetcher:typeof fetch=async(req,init={})=>{
  const url=new URL(String(req));
  if(url.pathname.endsWith('/events')&&(init.method??'GET')==='GET'){listed.push(url);return json({items});}
  const id=decodeURIComponent(url.pathname.split('/').at(-1)!);const found=items.find(i=>i.id===id);
  if((init.method??'GET')==='GET')return found?json(found):json({},404);
  if(init.method==='DELETE'){items=items.filter(i=>i.id!==id);return new Response(null,{status:204});}
  return json({},400);
};
let oauth:CalendarOAuth,calendar:CalendarService;
const ctx=():AssistantContext=>({userId:ownerA,identityId:'',conversationId:''});
const find=(title:string,start='2026-11-15T03:00:00.000Z',end='2026-11-30T03:00:00.000Z')=>asUser(adapter(db),ownerA,c=>calendar.find(c,ctx(),title,start,end,'America/Argentina/Cordoba'));

beforeEach(async()=>{
  db=new PGlite();await migrate(db);await seed(db);items=[];listed.length=0;
  oauth=new CalendarOAuth(adapter(db),options,new GoogleHttp(fetcher,async()=>{}));calendar=new CalendarService(oauth);
  await asUser(adapter(db),ownerA,c=>c.query('INSERT INTO nexo.calendar_connections(owner_id,credentials,expires_at) VALUES($1,$2,$3)',[ownerA,oauth.cipher.encrypt(ownerA,{access:'fake-access-A',refresh:'fake-refresh-A'}),new Date(Date.now()+3600000)]));
});
afterEach(async()=>{await db.close();});

describe('CalendarService.find',()=>{
  it('matches without case or accents, in both directions, skips cancelled events and asks Google for exactly the range',async()=>{
    items=[ev('e1','Reunión de cátedra','2026-11-20T13:00:00Z'),ev('e2','Prueba de aviso','2026-11-21T13:00:00Z'),ev('e3','reunion de catedra (cancelada)','2026-11-22T13:00:00Z','cancelled'),ev('e4','Té','2026-11-23T13:00:00Z')];
    expect((await find('REUNION DE CATEDRA')).map(e=>e.eventId)).toEqual(['e1']);
    expect((await find('evento prueba de aviso')).map(e=>e.eventId)).toEqual(['e2']);   // event title inside the request
    expect((await find('té con amigos')).map(e=>e.eventId)).toEqual([]);                 // titles under 4 characters only match forwards
    expect(listed.at(-1)!.searchParams.get('timeMin')).toBe('2026-11-15T03:00:00.000Z');
    expect(listed.at(-1)!.searchParams.get('timeMax')).toBe('2026-11-30T03:00:00.000Z');
    expect(listed.at(-1)!.searchParams.get('singleEvents')).toBe('true');
  });
  it('returns at most 20 events (soonest first) and caches every active one it read',async()=>{
    items=Array.from({length:25},(_,i)=>ev(`x${String(i).padStart(2,'0')}`,`Clase ${i}`,new Date(Date.UTC(2026,10,16,13+i%5,0)+i*86400000/2).toISOString()));
    const out=await find('');
    expect(out).toHaveLength(20);
    expect(out[0]!.eventId).toBe('x00');
    expect((await db.query('SELECT count(*)::int n FROM nexo.calendar_events WHERE owner_id=$1',[ownerA])).rows[0]).toEqual({n:25});
  });
  it('the delete preview and calendar.get show the real title and time but no internal id; the stored history keeps the reference',async()=>{
    items=[ev('evt-interno-123','Prueba de aviso','2026-11-21T01:35:00Z')];
    const draft=await asUser(adapter(db),ownerA,c=>calendar.prepare(c,ctx(),{type:'calendar.delete',fields:{eventId:'evt-interno-123'}}));
    expect(draft.fields._summary).toContain('Prueba de aviso');
    expect(draft.fields._summary).not.toContain('evt-interno-123');
    expect(draft.fields._summary).not.toContain('ID:');
    const out=await asUser(adapter(db),ownerA,c=>calendar.query(c,ctx(),{type:'calendar.get',fields:{eventId:'evt-interno-123',timezone:'America/Argentina/Cordoba'}}));
    expect(typeof out==='object'&&out.text).not.toContain('evt-interno-123');
    expect(typeof out==='object'&&out.stored).toContain('[ref evento: evt-interno-123]');
  });
  it('end to end: the delete preview hides the id, «sí» deletes the real event, and the next edit still resolves it',async()=>{
    items=[ev('evt-interno-456','Turno médico','2026-11-25T13:00:00Z'),ev('evt-interno-789','Clase de inglés','2026-11-26T21:00:00Z')];
    await db.exec(`UPDATE nexo.send_budgets SET limit_micros=1000000;UPDATE nexo.usage_budgets SET limit_amount=1000000;UPDATE nexo.assistant_settings SET timezone='America/Argentina/Cordoba'`);
    await db.exec(`INSERT INTO nexo.usage_budgets(owner_id,metric,unit,limit_amount) SELECT owner_id,'llm_tokens','tokens',100000 FROM (VALUES(NULL::uuid),('${ownerA}'::uuid),('${ownerB}'::uuid)) owners(owner_id)`);
    await new EventRepository(adapter(db)).accept([input('cf-e2e','123456789','text')]);
    const conv=(await db.query<{id:string;identity_id:string}>('SELECT id,identity_id FROM nexo.conversations WHERE owner_id=$1',[ownerA])).rows[0]!;
    const c2:AssistantContext={userId:ownerA,conversationId:conv.id,identityId:conv.identity_id};
    let next:Interpretation={kind:'draft',draft:{type:'calendar.delete',fields:{eventId:'evt-interno-456'}}};
    const engine=new ConversationEngine(adapter(db),{interpret:async()=>next} as LlmPort,calendar,{llmBudgetTokens:100,now:()=>new Date('2026-11-21T12:00:00Z')});
    let n=0;const say=(text:string)=>engine.respond(c2,{id:`cf-e2e-${n++}`,text,kind:'text',receivedAt:new Date('2026-11-21T12:00:00Z')});
    const preview=await say('borrá el turno médico');
    expect(preview).toContain('Turno médico');expect(preview).not.toContain('evt-interno-456');expect(preview).not.toContain('ID:');
    await say('sí');
    expect(items.map(i=>i.id)).toEqual(['evt-interno-789']);
    // A later change of the other event, by its stored reference, still reaches the real event behind the hidden id.
    next={kind:'draft',draft:{type:'calendar.delete',fields:{eventId:'evt-interno-789'}}};
    const second=await say('borrá también la clase de inglés');
    expect(second).toContain('Clase de inglés');expect(second).not.toContain('evt-interno-789');
    await say('sí');
    expect(items).toEqual([]);
  });
});

describe('engine lookup: exact local days with DST, and the new title on an update',()=>{
  let seen:Array<{title:string;start:string;end:string}>;let agenda:Array<{eventId:string;title:string;when:string}>;const prepared:ActionDraft[]=[];
  const port:ActionPort={
    find:async(_c,_x,title,start,end)=>{seen.push({title,start,end});const p=(v:string)=>v.normalize('NFD').replace(/\p{M}/gu,'').toLowerCase();return agenda.filter(e=>!title||p(e.title).includes(p(title)));},
    prepare:async(_c,_x,draft)=>{prepared.push(draft);return {...draft,fields:{...draft.fields,_etag:'e',_summary:'Prueba de aviso — evento real'}};},
    execute:async()=>({text:'ok'}),
  };
  let c:AssistantContext;let seq=0;
  async function engineFor(timezone:string,next:(i:LlmInput)=>Interpretation) {
    await db.exec(`UPDATE nexo.send_budgets SET limit_micros=1000000;UPDATE nexo.usage_budgets SET limit_amount=1000000;UPDATE nexo.assistant_settings SET timezone='${timezone}'`);
    await db.exec(`INSERT INTO nexo.usage_budgets(owner_id,metric,unit,limit_amount) SELECT owner_id,'llm_tokens','tokens',100000 FROM (VALUES(NULL::uuid),('${ownerA}'::uuid),('${ownerB}'::uuid)) owners(owner_id)`);
    await new EventRepository(adapter(db)).accept([input(`cf-${seq++}`,'123456789','text')]);
    const conv=(await db.query<{id:string;identity_id:string}>('SELECT id,identity_id FROM nexo.conversations WHERE owner_id=$1',[ownerA])).rows[0]!;
    c={userId:ownerA,conversationId:conv.id,identityId:conv.identity_id};
    return new ConversationEngine(adapter(db),{interpret:async(i:LlmInput)=>next(i)} as LlmPort,port,{llmBudgetTokens:100,now:()=>new Date('2026-11-21T12:00:00Z')});
  }
  beforeEach(()=>{seen=[];agenda=[{eventId:'ev-real',title:'Prueba de aviso',when:'sábado 21/11, 22:35 a 23:05'}];prepared.length=0;});
  const say=(e:ConversationEngine,text:string)=>e.respond(c,{id:`cf-msg-${seq++}`,text,kind:'text',receivedAt:new Date('2026-11-21T12:00:00Z')});
  it('a 25-hour day (Madrid, end of DST, 2026-10-25) is searched from local midnight to the next local midnight',async()=>{
    const e=await engineFor('Europe/Madrid',()=>({kind:'draft',draft:{type:'calendar.delete',fields:{title:'Prueba de aviso',start:'2026-10-25'}}}));
    await say(e,'borrá prueba de aviso del 25 de octubre');
    expect(seen[0]).toMatchObject({start:'2026-10-24T22:00:00.000Z',end:'2026-10-25T23:00:00.000Z'});
    expect((Date.parse(seen[0]!.end)-Date.parse(seen[0]!.start))/3600000).toBe(25);
  });
  it('a 23-hour day (Madrid, start of DST, 2026-03-29) covers exactly 23 hours',async()=>{
    const e=await engineFor('Europe/Madrid',()=>({kind:'draft',draft:{type:'calendar.delete',fields:{title:'Prueba de aviso',start:'2026-03-29T10:00:00+02:00'}}}));
    await say(e,'borrá prueba de aviso del 29 de marzo');
    expect(seen[0]).toMatchObject({start:'2026-03-28T23:00:00.000Z',end:'2026-03-29T22:00:00.000Z'});
    expect((Date.parse(seen[0]!.end)-Date.parse(seen[0]!.start))/3600000).toBe(23);
  });
  it('the ±7-day window also starts and ends at local midnight',async()=>{
    const e=await engineFor('America/Argentina/Cordoba',()=>({kind:'draft',draft:{type:'calendar.delete',fields:{title:'Prueba de aviso'}}}));
    await say(e,'borrá prueba de aviso');
    expect(seen[0]).toMatchObject({start:'2026-11-14T03:00:00.000Z',end:'2026-11-29T03:00:00.000Z'});
  });
  it('an update that carries the NEW title finds the event the user named instead of answering «No encontré»',async()=>{
    const e=await engineFor('America/Argentina/Cordoba',()=>({kind:'draft',draft:{type:'calendar.update',fields:{title:'Reunión de equipo'}}}));
    const reply=await say(e,'cambiá el título de prueba de aviso a reunión de equipo');
    expect(reply).not.toContain('No encontré');
    expect(reply).toContain('Preparé una propuesta para modificar un evento');
    expect(prepared[0]!.fields).toMatchObject({eventId:'ev-real',title:'Reunión de equipo'});
  });
  it('an update whose event cannot be identified asks which one (no «No encontré»)',async()=>{
    const e=await engineFor('America/Argentina/Cordoba',()=>({kind:'draft',draft:{type:'calendar.update',fields:{title:'Reunión de equipo'}}}));
    expect(await say(e,'ponele de título reunión de equipo')).toBe('¿Qué evento querés cambiar? Decime su título actual o el día.');
  });
  it('the event follow-up stays under the 24 KB input cap with many long events and a long history',async()=>{
    agenda=Array.from({length:20},(_,i)=>({eventId:`ev-${i}`,title:`Evento ${i} ${'x'.repeat(180)}`,when:'lunes 23/11, 10:00 a 11:00'}));
    const calls:LlmInput[]=[];
    const e=await engineFor('America/Argentina/Cordoba',(i):Interpretation=>{calls.push(i);return /^relleno/.test(i.text)?{kind:'reply',text:'r'.repeat(990)}:i.events?{kind:'draft',draft:{type:'calendar.delete',fields:{eventId:'ev-3'}}}:{kind:'draft',draft:{type:'calendar.delete',fields:{}}};});
    for(let k=0;k<6;k++)await say(e,`relleno ${k} ${'y'.repeat(900)}`);
    calls.length=0;
    await say(e,'borrá ese evento');
    expect(calls).toHaveLength(2);
    expect(Buffer.byteLength(JSON.stringify(calls[1]))).toBeLessThanOrEqual(22000);
    expect(prepared.at(-1)!.fields.eventId).toBe('ev-3');
  });
});

/** Live bug 2026-11-22 23:53: «decime los finales que tenemos dentro de noviembre y diciembre» answered «Los datos de Calendar son inválidos». */
describe('calendar.list: 92-day range, offer instead of «invalid», specific errors, exam words filter',()=>{
  const list=(fields:Record<string,string>)=>asUser(adapter(db),ownerA,c=>calendar.query(c,ctx(),{type:'calendar.list',fields:{timezone:'America/Argentina/Cordoba',...fields}}));
  const text=(out:unknown)=>typeof out==='string'?out:(out as {text:string}).text;
  it('1. today → 31/12 (~38 days) is listed, across pages',async()=>{
    items=[ev('n1','Final de Análisis','2026-12-10T13:00:00Z'),ev('n2','Clase','2026-11-25T13:00:00Z')];
    const out=text(await list({start:'2026-11-23T03:00:00.000Z',end:'2027-01-01T03:00:00.000Z'}));
    expect(out).toContain('Final de Análisis');expect(out).not.toContain('inválidos');
  });
  it('2. over 92 days is not «invalid»: it offers the longest range',async()=>{
    const out=text(await list({start:'2026-11-23T03:00:00.000Z',end:'2027-06-01T03:00:00.000Z'}));
    expect(out).toBe('Puedo buscar hasta 3 meses por vez. ¿Te muestro hasta el 22/02?');
    expect(listed).toHaveLength(0);
  });
  it('3. specific messages for a bad date and a bad zone, never the generic one',async()=>{
    const bad=await list({start:'mañana',end:'2026-12-01T03:00:00.000Z'}),reversed=await list({start:'2026-12-02T03:00:00.000Z',end:'2026-12-01T03:00:00.000Z'});
    const zone=await list({start:'2026-11-23T03:00:00.000Z',end:'2026-12-01T03:00:00.000Z',timezone:'Marte/Base'});
    expect(bad).toContain('No entendí alguna de las fechas');expect(reversed).toContain('No entendí alguna de las fechas');
    expect(zone).toContain('Tu zona horaria guardada no es válida');
    for(const out of [bad,reversed,zone])expect(out).not.toContain('Los datos de Calendar son inválidos');
  });
  it('4. the exact live phrase lists only the Calendar finales, with human dates and no ISO or zone',async()=>{
    items=[ev('f1','Final de Análisis Matemático','2026-12-10T13:00:00Z'),ev('f2','Clase de inglés','2026-11-26T21:00:00Z'),ev('f3','FINAL Física','2026-11-30T13:00:00Z'),ev('f4','Parcial de Química','2026-12-03T13:00:00Z')];
    await db.exec(`UPDATE nexo.send_budgets SET limit_micros=1000000;UPDATE nexo.usage_budgets SET limit_amount=1000000;UPDATE nexo.assistant_settings SET timezone='America/Argentina/Cordoba'`);
    await db.exec(`INSERT INTO nexo.usage_budgets(owner_id,metric,unit,limit_amount) SELECT owner_id,'llm_tokens','tokens',100000 FROM (VALUES(NULL::uuid),('${ownerA}'::uuid),('${ownerB}'::uuid)) owners(owner_id)`);
    await new EventRepository(adapter(db)).accept([input('cf-finales','123456789','text')]);
    const conv=(await db.query<{id:string;identity_id:string}>('SELECT id,identity_id FROM nexo.conversations WHERE owner_id=$1',[ownerA])).rows[0]!;
    const c2:AssistantContext={userId:ownerA,conversationId:conv.id,identityId:conv.identity_id};
    // C43: Gemini answers the live phrase with the structured agenda (months 11 and 12, kind «finales»).
    const engine=new ConversationEngine(adapter(db),new ScriptedInterpreter(corpus),calendar,{llmBudgetTokens:100,now:()=>new Date('2026-11-23T02:53:00Z')});
    const out=await engine.respond(c2,{id:'cf-finales-1',text:'decime los finales que tenemos dentro de noviembre y diciembre',kind:'text',receivedAt:new Date('2026-11-23T02:53:00Z')});
    expect(out).toContain('Final de Análisis Matemático');expect(out).toContain('FINAL Física');
    expect(out).not.toContain('Clase de inglés');expect(out).not.toContain('Parcial de Química');expect(out).not.toContain('inválidos');
    expect(out).not.toMatch(/\d{4}-\d{2}-\d{2}|T\d{2}:\d{2}|America\//);
  });
});

describe('exam filter review (63acece): no over-matching, user words only, the «…y N más» note survives',()=>{
  let seq=0;
  async function ask(text:string,fallback?:Interpretation) {
    await db.exec(`UPDATE nexo.send_budgets SET limit_micros=1000000;UPDATE nexo.usage_budgets SET limit_amount=1000000;UPDATE nexo.assistant_settings SET timezone='America/Argentina/Cordoba'`);
    await db.exec(`INSERT INTO nexo.usage_budgets(owner_id,metric,unit,limit_amount) SELECT owner_id,'llm_tokens','tokens',100000 FROM (VALUES(NULL::uuid),('${ownerA}'::uuid),('${ownerB}'::uuid)) owners(owner_id) ON CONFLICT DO NOTHING`);
    await new EventRepository(adapter(db)).accept([input(`cf-x${seq}`,'123456789','text')]);
    const conv=(await db.query<{id:string;identity_id:string}>('SELECT id,identity_id FROM nexo.conversations WHERE owner_id=$1',[ownerA])).rows[0]!;
    const engine=new ConversationEngine(adapter(db),new ScriptedInterpreter(corpus,fallback?()=>fallback:undefined),calendar,{llmBudgetTokens:100,now:()=>new Date('2026-11-23T02:53:00Z')});
    return engine.respond({userId:ownerA,conversationId:conv.id,identityId:conv.identity_id},{id:`cf-x-${seq++}`,text,kind:'text',receivedAt:new Date('2026-11-23T02:53:00Z')});
  }
  beforeEach(()=>{items=[ev('a','Final de Física','2026-11-30T13:00:00Z'),ev('b','Finalizar informe','2026-12-01T13:00:00Z'),ev('c','Parcialmente libre','2026-12-02T13:00:00Z'),ev('d','Parciales de Química','2026-12-03T13:00:00Z'),ev('e','Clase','2026-12-04T13:00:00Z')];});
  it('«al final del mes» / «hasta el final de diciembre» list the whole agenda',async()=>{
    // C39 (to the end of the month, so the November events) and C41 (to the end of December): the kind «final» quoted by the
    // model is discarded because «final del mes» / «final de diciembre» is the end of a period, never an exam.
    const november=[ev('a','Final de Física','2026-11-30T13:00:00Z'),ev('b','Finalizar informe','2026-11-26T13:00:00Z'),ev('c','Parcialmente libre','2026-11-27T13:00:00Z'),ev('e','Clase','2026-11-28T13:00:00Z')];
    const december=items;
    for(const [phrase,events] of [['qué tengo al final del mes',november],['decime todo hasta el final de diciembre',december]] as const) {
      items=[...events];
      const out=await ask(phrase);
      for(const t of ['Final de Física','Finalizar informe','Parcialmente libre','Clase'])expect(out).toContain(t);
    }
  });
  it('title match is by whole word: «finales» does not bring «Finalizar», «parciales» does not bring «Parcialmente»',async()=>{
    const result=await asUser(adapter(db),ownerA,c=>calendar.query(c,ctx(),{type:'calendar.list',fields:{start:'2026-11-23T03:00:00Z',end:'2027-01-01T03:00:00Z',timezone:'America/Argentina/Cordoba',_titleWords:'final,parcial'}}));
    const out=typeof result==='string'?result:result.text;
    expect(out).toContain('Final de Física');expect(out).toContain('Parciales de Química');
    expect(out).not.toContain('Finalizar informe');expect(out).not.toContain('Parcialmente libre');expect(out).not.toContain('Clase');
  });
  it('singular «examen» filters too, singular «final»/«parcial» do not',async()=>{
    items=[ev('x1','Examen de Química','2026-12-05T13:00:00Z'),ev('x2','Exámenes recuperatorios','2026-12-06T13:00:00Z'),ev('x3','Clase','2026-12-07T13:00:00Z'),ev('x4','Final de Física','2026-12-08T13:00:00Z')];
    const result=await asUser(adapter(db),ownerA,c=>calendar.query(c,ctx(),{type:'calendar.list',fields:{start:'2026-11-23T03:00:00Z',end:'2027-01-01T03:00:00Z',timezone:'America/Argentina/Cordoba',_titleWords:'examen'}}));
    const out=typeof result==='string'?result:result.text;
    expect(out).toContain('Examen de Química');expect(out).toContain('Exámenes recuperatorios');expect(out).not.toContain('Clase');expect(out).not.toContain('Final de Física');
    const all=await ask('qué tengo para el parcial y hasta el final del año');
    for(const t of ['Examen de Química','Clase','Final de Física'])expect(all).toContain(t);
  });
  it('a _titleWords field from the interpreter never filters (rejected upstream; deleted before Calendar anyway)',async()=>{
    const out=await ask('qué tengo en diciembre',{kind:'query',query:{type:'calendar.list',fields:{start:'2026-11-23T03:00:00.000Z',end:'2027-01-01T03:00:00.000Z',_titleWords:'final'}}});
    expect(out).not.toContain('No encontré eventos con ese nombre');expect(out).not.toContain('Final de Física');
  });
  it('with long titles and many events the list stays under 3900 characters and keeps the «…y N más» note',async()=>{
    items=Array.from({length:60},(_,i)=>ev(`l${i}`,`Clase ${i} `+'x'.repeat(190),new Date(Date.UTC(2026,10,24)+i*86400000).toISOString()));
    const out=await asUser(adapter(db),ownerA,c=>calendar.query(c,ctx(),{type:'calendar.list',fields:{timezone:'America/Argentina/Cordoba',start:'2026-11-23T03:00:00.000Z',end:'2027-02-01T03:00:00.000Z'}})) as {text:string;stored:string};
    expect(out.stored.length).toBeLessThanOrEqual(3900);
    expect(out.text).toMatch(/…y \d+ eventos más\. Pedime un rango más corto para verlos\.$/);
    const shown=out.text.split('\n').filter(l=>l.startsWith('- ')).length,rest=Number(/…y (\d+)/.exec(out.text)![1]);
    expect(shown+rest).toBe(60);
  });
});
