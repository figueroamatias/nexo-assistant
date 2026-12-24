import { PGlite } from '@electric-sql/pglite';
import { afterEach,beforeEach,describe,expect,it } from 'vitest';
import { adapter,migrate,ownerA,ownerB,seed } from './helpers/database.js';
import { input } from './helpers/transport.js';
import { asUser } from '../src/providers/database.js';
import { CalendarOAuth } from '../src/calendar/oauth.js';
import { GoogleHttp } from '../src/calendar/http.js';
import { CalendarService } from '../src/calendar/service.js';
import { parseExtraCalendars } from '../src/calendar/calendars.js';
import { EventRepository } from '../src/repositories/events.js';
import { ConversationEngine } from '../src/assistant/conversation.js';
import { ScriptedInterpreter } from './helpers/scripted-llm.js';
import { corpus } from './fixtures/agenda-corpus.js';
import { DailySummary } from '../src/automations/summary.js';
import { readConfig } from '../src/config.js';
import type { AssistantContext,CalendarQuery,Interpretation,LlmPort } from '../src/assistant/contracts.js';

/**
 * Stage 9 (2026-11-24): Nexo reads primary + a fixed list of extra calendars (GOOGLE_CALENDAR_EXTRA_IDS) and writes only to
 * primary. Synthetic calendar IDs; the real ones live only in Render.
 */
const FAC='facultad-sintetico@group.calendar.google.com',FAM='familia-sintetico@group.calendar.google.com',HIDDEN='gym-sintetico@group.calendar.google.com';
const zone='America/Argentina/Cordoba';
type Ev={id:string;summary:string;status:string;etag:string;transparency?:string;start:{dateTime?:string;date?:string};end:{dateTime?:string;date?:string}};
const timed=(id:string,summary:string,start:string,end:string,transparency?:string):Ev=>({id,summary,status:'confirmed',etag:'"v1"',...(transparency?{transparency}:{}),start:{dateTime:start},end:{dateTime:end}});
const allDay=(id:string,summary:string,date:string,next:string,transparency?:string):Ev=>({id,summary,status:'confirmed',etag:'"v1"',...(transparency?{transparency}:{}),start:{date},end:{date:next}});
let db:PGlite,calendar:CalendarService,store:Record<string,Ev[]>,down:Set<string>;
const calls:Array<{calendar:string;method:string}>=[];
const json=(body:unknown,status=200)=>new Response(JSON.stringify(body),{status,headers:{'content-type':'application/json'}});
const fetcher:typeof fetch=async(req,init={})=>{
  const url=new URL(String(req)),method=init.method??'GET';
  const m=/\/calendar\/v3\/calendars\/([^/]+)\/events(?:\/([^/]+))?$/.exec(url.pathname);if(!m)return json({},404);
  const cal=decodeURIComponent(m[1]!),id=m[2]?decodeURIComponent(m[2]):undefined;calls.push({calendar:cal,method});
  if(down.has(cal))return json({error:{code:403,errors:[{reason:'forbidden'}]}},403);
  const list=store[cal]??=[];
  if(method==='GET'&&!id)return json({items:list,...(url.searchParams.has('showDeleted')?{nextSyncToken:'sync-1'}:{})});
  if(method==='GET')return list.find(e=>e.id===id)?json(list.find(e=>e.id===id)):json({},404);
  const body=JSON.parse(String(init.body??'{}')) as Partial<Ev>;
  if(method==='POST'){const e={...timed(`nuevo-${list.length}`,'',body.start?.dateTime??'',body.end?.dateTime??''),...body,status:'confirmed',etag:'"v1"'} as Ev;list.push(e);return json(e);}
  if(method==='PATCH'){const e=list.find(x=>x.id===id)!;Object.assign(e,body,{etag:'"v2"'});return json(e);}
  return json({},400);
};
const ctx=():AssistantContext=>({userId:ownerA,identityId:'',conversationId:''});
const q=(query:CalendarQuery)=>asUser(adapter(db),ownerA,c=>calendar.query(c,ctx(),query));
const text=(out:unknown)=>typeof out==='string'?out:(out as {text:string}).text;
const fmt=new Intl.DateTimeFormat('es-AR',{timeZone:zone,dateStyle:'short',timeStyle:'short'});
/** Free slot in the service's own format (local times in Córdoba, UTC−3). */
const slot=(from:string,to:string)=>`${fmt.format(new Date(from))} → ${fmt.format(new Date(to))}`;
const nov={timezone:zone,start:'2026-11-01T03:00:00.000Z',end:'2027-01-01T03:00:00.000Z'};

beforeEach(async()=>{
  db=new PGlite();await migrate(db);await seed(db);calls.length=0;down=new Set();
  store={primary:[timed('p1','Trabajo','2026-11-26T12:00:00Z','2026-11-26T20:00:00Z'),timed('p2','Bian','2026-11-26T22:00:00Z','2026-11-26T23:00:00Z','transparent')],
    [FAC]:[timed('f1','Final física 3','2026-11-26T12:00:00Z','2026-11-26T13:00:00Z'),timed('f2','Parcial Taller Aco2','2026-11-04T13:30:00Z','2026-11-04T15:30:00Z'),
      timed('f3','Recuperatorio OAE','2026-12-02T19:00:00Z','2026-12-02T20:00:00Z','transparent'),allDay('f4','Final Física 3','2026-12-10','2026-12-11','transparent'),allDay('f5','Entrega TP','2026-12-09','2026-12-10')],
    [FAM]:[allDay('m1','Cumple felipe','2026-11-27','2026-11-28'),timed('m2','Almuerzo familiar','2026-12-02T15:00:00Z','2026-12-02T17:00:00Z')],
    [HIDDEN]:[timed('h1','Gym viejo','2026-11-26T12:00:00Z','2026-11-26T13:00:00Z')]};
  const oauth=new CalendarOAuth(adapter(db),{clientId:'test-client',clientSecret:'fake-client-secret',redirectUri:'http://localhost:3000/oauth/calendar/callback',encryptionKey:Buffer.alloc(32,7).toString('base64')},new GoogleHttp(fetcher,async()=>{}));
  calendar=new CalendarService(oauth,parseExtraCalendars(`Facultad:timed=${FAC},Familia=${FAM}`));
  await asUser(adapter(db),ownerA,c=>c.query('INSERT INTO nexo.calendar_connections(owner_id,credentials,expires_at) VALUES($1,$2,$3)',[ownerA,oauth.cipher.encrypt(ownerA,{access:'fake-access-A',refresh:'fake-refresh-A'}),new Date(Date.now()+3600000)]));
  await db.query('UPDATE nexo.assistant_settings SET timezone=$1',[zone]);
});
afterEach(async()=>{await db.close();});

describe('extra calendars: read primary + Facultad + Familia, write only primary',()=>{
  it('finds the finales in Facultad, named by calendar, and leaves out other kinds',async()=>{
    const out=text(await q({type:'calendar.list',fields:{...nov,_titleWords:'final'}}));
    expect(out).toContain('Final física 3 · Facultad');expect(out).toContain('Final Física 3 · Facultad');
    expect(out).not.toContain('Trabajo');expect(out).not.toContain('Parcial Taller');expect(out).not.toContain('Cumple');
  });
  it('a request without a kind shows events of the three calendars, each with its source',async()=>{
    const out=await q({type:'calendar.list',fields:nov}) as {text:string;stored:string};
    for(const line of ['Trabajo · Principal','Final física 3 · Facultad','Cumple felipe · Familia','Almuerzo familiar · Familia'])expect(out.text).toContain(line);
    // Sorted by time across calendars: the 4/11 parcial comes before the 26/11 work day.
    expect(out.text.indexOf('Parcial Taller Aco2')).toBeLessThan(out.text.indexOf('Trabajo'));
    // Only primary events keep an edit reference in the history; the IDs of the extra calendars never appear.
    expect(out.stored).toContain('[ref evento: p1]');expect(out.stored).not.toContain('[ref evento: f1]');
    for(const t of [out.text,out.stored])for(const id of [FAC,FAM,HIDDEN])expect(t).not.toContain(id);
  });
  it('a calendar outside the list is never read',async()=>{
    await q({type:'calendar.list',fields:nov});await q({type:'calendar.availability',fields:nov});
    expect(calls.some(c=>c.calendar===HIDDEN)).toBe(false);
    expect(new Set(calls.map(c=>c.calendar))).toEqual(new Set(['primary',FAC,FAM]));
  });
  it('free time: a timed Facultad event marked Disponible blocks; Facultad all-day does not; primary Disponible does not; Familia Ocupado blocks',async()=>{
    // 26/11 08:00–21:00: Trabajo 09–17 (primary busy) covers Final física 3 09–10; Bian 19–20 is Disponible in primary → free.
    let out=text(await q({type:'calendar.availability',fields:{timezone:zone,start:'2026-11-26T11:00:00Z',end:'2026-11-27T00:00:00Z'}}));
    expect(out).toContain('Disponibilidad según Principal, Facultad, Familia:');
    expect(out).toContain(slot('2026-11-26T11:00:00Z','2026-11-26T12:00:00Z'));expect(out).toContain(slot('2026-11-26T20:00:00Z','2026-11-27T00:00:00Z'));
    // 2/12 11:00–18:00: Almuerzo familiar 12–14 (Familia busy) and Recuperatorio OAE 16–17 (Facultad timed, marked Disponible) block.
    out=text(await q({type:'calendar.availability',fields:{timezone:zone,start:'2026-12-02T14:00:00Z',end:'2026-12-02T21:00:00Z'}}));
    expect(out).toContain(slot('2026-12-02T14:00:00Z','2026-12-02T15:00:00Z'));expect(out).toContain(slot('2026-12-02T17:00:00Z','2026-12-02T19:00:00Z'));expect(out).toContain(slot('2026-12-02T20:00:00Z','2026-12-02T21:00:00Z'));
    expect(out).not.toContain(slot('2026-12-02T19:00:00Z','2026-12-02T20:00:00Z'));expect(out.split('\n')).toHaveLength(4);
    // 9/12 and 10/12: Facultad all-day events (busy and Disponible) never block.
    out=text(await q({type:'calendar.availability',fields:{timezone:zone,start:'2026-12-09T12:00:00Z',end:'2026-12-10T21:00:00Z'}}));
    expect(out).toContain(slot('2026-12-09T12:00:00Z','2026-12-10T21:00:00Z'));
    // 27/11: Familia all-day Ocupado blocks the whole day, as Google marks it.
    out=text(await q({type:'calendar.availability',fields:{timezone:zone,start:'2026-11-27T12:00:00Z',end:'2026-11-27T21:00:00Z'}}));
    expect(out).toBe('No hay disponibilidad en ese intervalo.');
  });
  it('a calendar that fails does not break the answer: the others answer and the failing one is named; all failing is an error',async()=>{
    down.add(FAM);
    const out=text(await q({type:'calendar.list',fields:nov}));
    expect(out.split('\n')[0]).toBe('⚠️ No pude leer el calendario «Familia»; muestro los demás.');
    expect(out).toContain('Trabajo · Principal');expect(out).toContain('Final física 3 · Facultad');expect(out).not.toContain('Cumple felipe');
    const free=text(await q({type:'calendar.availability',fields:{timezone:zone,start:'2026-11-27T12:00:00Z',end:'2026-11-27T21:00:00Z'}}));
    expect(free).toContain('No pude leer el calendario «Familia»: puede haber ocupaciones que no veo.');expect(free).toContain('Disponibilidad según Principal, Facultad:');
    down.add(FAC);down.add('primary');
    expect(text(await q({type:'calendar.list',fields:nov}))).toContain('Google rechazó el permiso');
  });
  it('create and edit write only to the primary calendar',async()=>{
    await db.exec(`UPDATE nexo.send_budgets SET limit_micros=1000000;UPDATE nexo.usage_budgets SET limit_amount=1000000`);
    await db.exec(`INSERT INTO nexo.usage_budgets(owner_id,metric,unit,limit_amount) SELECT owner_id,'llm_tokens','tokens',100000 FROM (VALUES(NULL::uuid),('${ownerA}'::uuid),('${ownerB}'::uuid)) owners(owner_id)`);
    await new EventRepository(adapter(db)).accept([input('multi-w','123456789','text')]);
    const conv=(await db.query<{id:string;identity_id:string}>('SELECT id,identity_id FROM nexo.conversations WHERE owner_id=$1',[ownerA])).rows[0]!;
    const c2:AssistantContext={userId:ownerA,conversationId:conv.id,identityId:conv.identity_id};
    let next:Interpretation={kind:'draft',draft:{type:'calendar.create',fields:{title:'Estudiar física',start:'2026-11-25T10:00:00-03:00',end:'2026-11-25T12:00:00-03:00'}}};
    const engine=new ConversationEngine(adapter(db),{interpret:async()=>next} as LlmPort,calendar,{llmBudgetTokens:100,now:()=>new Date('2026-11-24T12:00:00Z')});
    let n=0;const say=(t:string)=>engine.respond(c2,{id:`multi-${n++}`,text:t,kind:'text',receivedAt:new Date('2026-11-24T12:00:00Z')});
    await say('agendá estudiar física mañana de 10 a 12');await say('sí');
    next={kind:'draft',draft:{type:'calendar.update',fields:{eventId:'p1',title:'Trabajo remoto'}}};
    await say('cambiá el título del trabajo del 26 a trabajo remoto');await say('sí');
    const writes=calls.filter(c=>c.method!=='GET');
    expect(writes.map(c=>c.method).sort()).toEqual(['PATCH','POST']);expect(writes.every(c=>c.calendar==='primary')).toBe(true);
    expect(store.primary!.some(e=>e.summary==='Estudiar física')).toBe(true);expect(store.primary!.find(e=>e.id==='p1')!.summary).toBe('Trabajo remoto');
    expect(store[FAC]!.length).toBe(5);expect(store[FAM]!.length).toBe(2);
  });
  it('daily summary lists today from the three calendars (revalidation)',async()=>{
    const summary=await new DailySummary(adapter(db),{calendar}).forFirstMessage(ownerA,new Date('2026-11-26T10:30:00Z'));
    expect(summary).toContain('Trabajo · Principal');expect(summary).toContain('Final física 3 · Facultad');
    const s2=await new DailySummary(adapter(db),{calendar}).forFirstMessage(ownerA,new Date('2026-11-27T10:30:00Z'));
    expect(s2).toContain('Cumple felipe · Familia');
  });
  it('hourly review: syncs primary only into the cache and reports an unreadable extra calendar without failing',async()=>{
    down.add(FAM);
    const out=await asUser(adapter(db),ownerA,c=>calendar.syncFor(c,ownerA));
    expect(out).toContain('Calendar sincronizado');expect(out).toContain('Sin acceso a: Familia.');expect(out).not.toContain(FAM);
    const cached=(await db.query<{event_id:string}>('SELECT event_id FROM nexo.calendar_events WHERE owner_id=$1 ORDER BY 1',[ownerA])).rows.map(r=>r.event_id);
    expect(cached).toEqual(['p1','p2']);
  });
  it('without GOOGLE_CALENDAR_EXTRA_IDS the output is the production one: primary only, no labels, same availability header',async()=>{
    const solo=new CalendarService(calendar.oauth,parseExtraCalendars(undefined));
    const read=(query:CalendarQuery)=>asUser(adapter(db),ownerA,c=>solo.query(c,ctx(),query)).then(text);
    const list=await read({type:'calendar.list',fields:nov});
    expect(list).toContain('Trabajo');expect(list).not.toContain(' · Principal');expect(list).not.toContain('Final física 3');
    const free=await read({type:'calendar.availability',fields:{timezone:zone,start:'2026-11-26T11:00:00Z',end:'2026-11-27T00:00:00Z'}});
    expect(free.split('\n')[0]).toBe(`Disponibilidad del calendario principal (${zone}):`);
    expect(calls.every(c=>c.calendar==='primary')).toBe(true);
  });
  it('primary failing while the extra calendars answer: their events are shown and primary is named',async()=>{
    down.add('primary');
    const out=text(await q({type:'calendar.list',fields:nov}));
    expect(out.split('\n')[0]).toBe('⚠️ No pude leer el calendario «Principal»; muestro los demás.');
    expect(out).toContain('Final física 3 · Facultad');expect(out).toContain('Cumple felipe · Familia');expect(out).not.toContain('Trabajo');
  });
  it('agenda path: the unreadable-calendar warning reaches the Calendar + notes answer',async()=>{
    down.add(FAM);
    await db.exec(`UPDATE nexo.send_budgets SET limit_micros=1000000;UPDATE nexo.usage_budgets SET limit_amount=1000000`);
    await db.exec(`INSERT INTO nexo.usage_budgets(owner_id,metric,unit,limit_amount) SELECT owner_id,'llm_tokens','tokens',100000 FROM (VALUES(NULL::uuid),('${ownerA}'::uuid),('${ownerB}'::uuid)) owners(owner_id)`);
    await new EventRepository(adapter(db)).accept([input('multi-agenda','123456789','text')]);
    const conv=(await db.query<{id:string;identity_id:string}>('SELECT id,identity_id FROM nexo.conversations WHERE owner_id=$1',[ownerA])).rows[0]!;
    const engine=new ConversationEngine(adapter(db),new ScriptedInterpreter(corpus),calendar,{llmBudgetTokens:100,now:()=>new Date('2026-11-24T12:00:00Z')});
    const reply=await engine.respond({userId:ownerA,conversationId:conv.id,identityId:conv.identity_id},{id:'multi-agenda-1',text:'decime los finales que tenemos en noviembre y diciembre',kind:'text',receivedAt:new Date('2026-11-24T12:00:00Z')});
    expect(reply).toContain('No pude leer el calendario «Familia»');expect(reply).toContain('Final física 3 · Facultad');expect(reply).toContain('Calendar · del 1/11 al 31/12');
  });
  it('GOOGLE_CALENDAR_EXTRA_IDS: strict format, at most 5, never echoed in errors',()=>{
    expect(parseExtraCalendars(undefined)).toEqual([]);
    expect(parseExtraCalendars(`Facultad:timed=${FAC}, Familia=${FAM}`)).toEqual([{name:'Facultad',id:FAC,timedAlwaysBusy:true},{name:'Familia',id:FAM,timedAlwaysBusy:false}]);
    for(const bad of [FAC,`Facultad=${FAC},Otra=${FAC}`,'Facultad=primary','Principal='+FAC,'X=persona@gmail.com',Array.from({length:6},(_,i)=>`C${i}=c${i}@group.calendar.google.com`).join(',')]) {
      expect(()=>parseExtraCalendars(bad)).toThrow('invalid_extra_calendars');
    }
    let message='';
    try {readConfig({NODE_ENV:'test',GOOGLE_CALENDAR_EXTRA_IDS:`Facultad=${FAC},roto`});}catch(error){message=String(error);}
    expect(message).toContain('GOOGLE_CALENDAR_EXTRA_IDS');expect(message).not.toContain(FAC);
  });
});
