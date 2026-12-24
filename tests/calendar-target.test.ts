import { PGlite } from '@electric-sql/pglite';
import { afterEach,beforeEach,describe,expect,it } from 'vitest';
import { adapter,migrate,ownerA,seed } from './helpers/database.js';
import { asUser } from '../src/providers/database.js';
import { CalendarOAuth } from '../src/calendar/oauth.js';
import { CalendarError,GoogleHttp } from '../src/calendar/http.js';
import { CalendarService } from '../src/calendar/service.js';
import { parseExtraCalendars,parseWritableCalendars } from '../src/calendar/calendars.js';
import type { ActionDraft,AssistantContext } from '../src/assistant/contracts.js';
import { RemindersService } from '../src/reminders/service.js';
import { readConfig } from '../src/config.js';

const FAC='facultad-prueba@group.calendar.google.com',FAM='familia-prueba@group.calendar.google.com';
const zone='America/Argentina/Cordoba';
type Event=Record<string,unknown>&{id:string;etag:string;status?:string};
let db:PGlite,calendar:CalendarService,ctx:AssistantContext,stores:Record<string,Map<string,Event>>;
const calls:Array<{calendar:string;method:string;body:Record<string,unknown>}>=[];
const json=(body:unknown,status=200)=>new Response(JSON.stringify(body),{status,headers:{'content-type':'application/json'}});
const fetcher:typeof fetch=async(request,init={})=>{
  const url=new URL(String(request)),match=/\/calendar\/v3\/calendars\/([^/]+)\/events(?:\/([^/]+))?$/.exec(url.pathname);
  if(!match)return json({},404);
  const target=decodeURIComponent(match[1]!),eventId=match[2]?decodeURIComponent(match[2]):undefined,method=init.method??'GET';
  const body=init.body?JSON.parse(String(init.body)) as Record<string,unknown>:{};calls.push({calendar:target,method,body});
  const store=stores[target]??=new Map();
  if(method==='GET'&&!eventId)return json({items:[...store.values()],...(url.searchParams.has('showDeleted')?{nextSyncToken:'sync-target'}:{})});
  if(method==='GET')return store.has(eventId!)?json(store.get(eventId!)):json({},404);
  if(method==='POST') {
    const id=String(body.id);if(store.has(id))return json({},409);
    const event={...body,id,etag:'"v1"',status:'confirmed'} as Event;store.set(id,event);return json(event);
  }
  const current=store.get(eventId!);if(!current)return json({},404);
  if(method==='DELETE'){store.delete(eventId!);return new Response(null,{status:204});}
  const event={...current,...body,etag:'"v2"'};store.set(eventId!,event);return json(event);
};

async function prepare(draft:ActionDraft) {return asUser(adapter(db),ownerA,client=>calendar.prepare(client,ctx,draft));}
async function execute(draft:ActionDraft,key:string) {
  await asUser(adapter(db),ownerA,client=>client.query(`INSERT INTO nexo.assistant_operations(owner_id,conversation_id,draft,status,idempotency_key,expires_at)
    VALUES($1,$2,$3::jsonb,'executing',$4,now()+interval '15 minutes')`,[ownerA,ctx.conversationId,JSON.stringify(draft),key]));
  return calendar.execute(ctx,draft,key);
}

beforeEach(async()=>{
  db=new PGlite();await migrate(db);await seed(db);calls.length=0;stores={primary:new Map(),[FAC]:new Map(),[FAM]:new Map()};
  const identity=(await db.query<{id:string}>('SELECT id FROM nexo.channel_identities WHERE owner_id=$1',[ownerA])).rows[0]!.id;
  const conversation=(await db.query<{id:string}>('INSERT INTO nexo.conversations(owner_id,identity_id) VALUES($1,$2) RETURNING id',[ownerA,identity])).rows[0]!.id;
  ctx={userId:ownerA,identityId:identity,conversationId:conversation};
  const oauth=new CalendarOAuth(adapter(db),{clientId:'test',clientSecret:'synthetic',redirectUri:'http://localhost:3000/oauth/calendar/callback',encryptionKey:Buffer.alloc(32,8).toString('base64')},new GoogleHttp(fetcher,async()=>{}));
  const extras=parseExtraCalendars(`Facultad:timed=${FAC},Familia=${FAM}`);
  calendar=new CalendarService(oauth,extras,parseWritableCalendars('Facultad',extras));
  await asUser(adapter(db),ownerA,client=>client.query(`INSERT INTO nexo.calendar_connections(owner_id,credentials,expires_at)
    VALUES($1,$2,$3)`,[ownerA,oauth.cipher.encrypt(ownerA,{access:'synthetic-access',refresh:'synthetic-refresh'}),new Date(Date.now()+3600000)]));
});
afterEach(async()=>{await db.close();});

describe('destino y color',()=>{
  it('crea un final en Facultad/Tomate, conserva idempotencia y cachea solo el nombre',async()=>{
    const draft=await prepare({type:'calendar.create',fields:{title:'Final Física 3',kind:'final',kindEvidence:'final',start:'2026-12-10T09:00:00-03:00',end:'2026-12-10T11:00:00-03:00',timezone:zone,agentReminders:'60'}});
    expect(draft.fields).toMatchObject({kind:'final',calendar:'Facultad',color:'rojo'});expect(draft.fields).not.toHaveProperty('kindEvidence');
    const key='00000000-0000-4000-8000-000000000901',result=await execute(draft,key);
    expect(result.text).toContain('en Facultad');expect(result.text).not.toContain(FAC);
    const post=calls.find(call=>call.method==='POST')!;expect(post.calendar).toBe(FAC);expect(post.body).toMatchObject({colorId:'11'});
    expect((post.body.extendedProperties as {private:Record<string,string>}).private.nexoOperation).toMatch(/^[a-f0-9]{64}$/);
    expect((await calendar.execute(ctx,draft,key)).text).toBe(result.text);expect(stores[FAC]!.size).toBe(1);
    const row=(await db.query<{calendar_name:string}>('SELECT calendar_name FROM nexo.calendar_events WHERE owner_id=$1',[ownerA])).rows[0]!;
    expect(row.calendar_name).toBe('Facultad');expect(JSON.stringify(row)).not.toContain(FAC);
    await asUser(adapter(db),ownerA,client=>new RemindersService(adapter(db),()=>new Date('2026-12-09T12:00:00Z')).syncCalendar(client,ownerA));
    expect((await db.query<{n:number}>("SELECT count(*)::int n FROM nexo.reminders WHERE owner_id=$1 AND source='calendar'",[ownerA])).rows[0]!.n).toBe(1);
  });

  it('rechaza Familia y cualquier calendario no habilitado en prepare y execute, sin escritura remota',async()=>{
    await expect(prepare({type:'calendar.create',fields:{title:'Cena',calendar:'Familia',start:'2026-12-10T20:00:00-03:00',end:'2026-12-10T21:00:00-03:00'}})).rejects.toEqual(expect.objectContaining({code:'calendar_denied'}));
    expect(calls).toHaveLength(0);
    const generation=String((await db.query<{generation:string}>('SELECT generation FROM nexo.calendar_connections WHERE owner_id=$1',[ownerA])).rows[0]!.generation);
    const forged:ActionDraft={type:'calendar.create',fields:{title:'Cena',kind:'otro',calendar:'Familia',start:'2026-12-10T20:00:00-03:00',end:'2026-12-10T21:00:00-03:00',_generation:generation}};
    await expect(execute(forged,'00000000-0000-4000-8000-000000000902')).rejects.toEqual(expect.objectContaining({code:'calendar_denied'}));
    expect(calls).toHaveLength(0);
  });

  it('una corrección de hora o color conserva el tipo y el calendario ya validados',async()=>{
    const original=await prepare({type:'calendar.create',fields:{title:'Defensa OAE',kind:'final',kindEvidence:'final',start:'2026-12-10T09:00:00-03:00',end:'2026-12-10T11:00:00-03:00',timezone:zone}});
    const time=await prepare({...original,fields:{...original.fields,start:'2026-12-10T10:00:00-03:00',end:'2026-12-10T12:00:00-03:00'}});
    expect(time.fields).toMatchObject({kind:'final',calendar:'Facultad',color:'rojo'});
    const color=await prepare({...original,fields:{...original.fields,color:'salvia'}});
    expect(color.fields).toMatchObject({kind:'final',calendar:'Facultad',color:'verde'});
    await execute(time,'00000000-0000-4000-8000-000000000905');
    expect(calls.find(call=>call.method==='POST')).toMatchObject({calendar:FAC,body:{colorId:'11'}});
  });
});

describe('series de cursada',()=>{
  const create:ActionDraft={type:'calendar.create',fields:{title:'Cursada Prueba',kind:'cursada',kindEvidence:'cursada',start:'2026-12-02T14:00:00-03:00',end:'2026-12-02T16:00:00-03:00',timezone:zone,repeatDays:'lu,mi',repeatUntil:'2026-12-18'}};
  it('crea la RRULE y solo permite borrar toda la serie propia',async()=>{
    const draft=await prepare(create);expect(draft.fields).toMatchObject({calendar:'Facultad',color:'azul',_repeatCount:'5'});
    await execute(draft,'00000000-0000-4000-8000-000000000903');
    const created=[...stores[FAC]!.values()][0]!;expect(created).toMatchObject({colorId:'9',recurrence:['RRULE:FREQ=WEEKLY;BYDAY=MO,WE;UNTIL=20261219T025959Z']});
    const deletion=await prepare({type:'calendar.delete',fields:{eventId:created.id}});
    expect(deletion.fields).toMatchObject({calendar:'Facultad',_series:'true',_seriesCount:'5'});
    expect((await execute(deletion,'00000000-0000-4000-8000-000000000904')).text).toContain('toda la serie');
    expect(stores[FAC]!.size).toBe(0);
  });

  it('rechaza editar una serie o borrar una serie ajena',async()=>{
    stores[FAC]!.set('serie-ajena',{id:'serie-ajena',etag:'"v1"',summary:'Cursada ajena',start:{dateTime:'2026-12-02T14:00:00-03:00'},end:{dateTime:'2026-12-02T16:00:00-03:00'},recurrence:['RRULE:FREQ=WEEKLY;BYDAY=WE;UNTIL=20261219T025959Z']});
    await expect(prepare({type:'calendar.delete',fields:{eventId:'serie-ajena',calendar:'Facultad'}})).rejects.toEqual(expect.objectContaining({code:'series_foreign'}));
    await expect(prepare({type:'calendar.update',fields:{eventId:'serie-ajena',calendar:'Facultad',title:'Otro'}})).rejects.toEqual(expect.objectContaining({code:'series_edit'}));
  });
});

it('find y sync incluyen Principal y Facultad escribible, nunca Familia',async()=>{
  stores.primary!.set('p',{id:'p',etag:'"v1"',summary:'Trabajo',start:{dateTime:'2026-12-01T10:00:00-03:00'},end:{dateTime:'2026-12-01T11:00:00-03:00'}});
  stores[FAC]!.set('f',{id:'f',etag:'"v1"',summary:'Final Física',start:{dateTime:'2026-12-02T10:00:00-03:00'},end:{dateTime:'2026-12-02T11:00:00-03:00'}});
  stores[FAM]!.set('x',{id:'x',etag:'"v1"',summary:'Final familiar',start:{dateTime:'2026-12-03T10:00:00-03:00'},end:{dateTime:'2026-12-03T11:00:00-03:00'}});
  const found=await asUser(adapter(db),ownerA,client=>calendar.find(client,ctx,'final','2026-12-01T00:00:00-03:00','2026-12-04T00:00:00-03:00',zone));
  expect(found.map(item=>item.eventId)).toEqual(['f']);expect(found[0]!.when).toContain('Facultad');
  expect(calls.some(call=>call.calendar===FAM)).toBe(false);
  calls.length=0;await asUser(adapter(db),ownerA,client=>calendar.syncFor(client,ownerA));
  expect(new Set(calls.map(call=>call.calendar))).toEqual(new Set(['primary',FAC,FAM]));
  const cached=(await db.query<{event_id:string;calendar_name:string|null}>('SELECT event_id,calendar_name FROM nexo.calendar_events WHERE owner_id=$1 ORDER BY event_id',[ownerA])).rows;
  expect(cached).toEqual([{event_id:'f',calendar_name:'Facultad'},{event_id:'p',calendar_name:null}]);
});

it('la configuración escribible usa solo nombres, valida extras y prohíbe Familia',()=>{
  const extras=parseExtraCalendars(`Facultad=${FAC},Familia=${FAM}`);
  expect(parseWritableCalendars('Facultad',extras)).toEqual(['Facultad']);
  expect(readConfig({DATABASE_URL:'postgres://localhost/nexo',GOOGLE_CALENDAR_EXTRA_IDS:`Facultad=${FAC}`,GOOGLE_CALENDAR_WRITABLE:'Facultad'}).GOOGLE_CALENDAR_WRITABLE).toBe('Facultad');
  expect(()=>readConfig({DATABASE_URL:'postgres://localhost/nexo',GOOGLE_CALENDAR_EXTRA_IDS:`Facultad=${FAC}`,GOOGLE_CALENDAR_WRITABLE:'Familia'})).toThrow('GOOGLE_CALENDAR_WRITABLE');
  expect(()=>parseWritableCalendars('Familia',extras)).toThrow('invalid_writable_calendars');
  expect(()=>parseWritableCalendars('Desconocido',extras)).toThrow('invalid_writable_calendars');
  expect(()=>new CalendarError('calendar_denied')).not.toThrow();
});
