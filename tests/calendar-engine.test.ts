import { PGlite } from '@electric-sql/pglite';
import { afterEach,beforeEach,describe,expect,it } from 'vitest';
import { adapter,migrate,ownerA,seed } from './helpers/database.js';
import { input } from './helpers/transport.js';
import { CalendarOAuth } from '../src/calendar/oauth.js';
import { GoogleHttp } from '../src/calendar/http.js';
import { CalendarService } from '../src/calendar/service.js';
import { parseExtraCalendars,parseWritableCalendars } from '../src/calendar/calendars.js';
import { EventRepository } from '../src/repositories/events.js';
import { asUser } from '../src/providers/database.js';
import { ConversationEngine,resolveExamDay,validateCalendarKind } from '../src/assistant/conversation.js';
import { ScriptedInterpreter } from './helpers/scripted-llm.js';
import type { AssistantContext,Interpretation } from '../src/assistant/contracts.js';

/** T-043 on the T-041 engine: kind validated against the message, preview header, exam hour question, recurrence, Familia. */
const FAC='facultad-prueba@group.calendar.google.com',FAM='familia-prueba@group.calendar.google.com';
const zone='America/Argentina/Cordoba';
type Event=Record<string,unknown>&{id:string;etag:string;status?:string};
let db:PGlite,c:AssistantContext,stores:Record<string,Map<string,Event>>,calls:Array<{calendar:string;method:string;body:Record<string,unknown>}>,seq=0;
let script:ScriptedInterpreter;
const json=(body:unknown,status=200)=>new Response(JSON.stringify(body),{status,headers:{'content-type':'application/json'}});
const fetcher:typeof fetch=async(request,init={})=>{
  const url=new URL(String(request)),match=/\/calendar\/v3\/calendars\/([^/]+)\/events(?:\/([^/]+))?$/.exec(url.pathname);
  if(!match)return json({},404);
  const target=decodeURIComponent(match[1]!),eventId=match[2]?decodeURIComponent(match[2]):undefined,method=init.method??'GET';
  const body=init.body?JSON.parse(String(init.body)) as Record<string,unknown>:{};calls.push({calendar:target,method,body});
  const store=stores[target]??=new Map();
  if(method==='GET'&&!eventId)return json({items:[...store.values()]});
  if(method==='GET')return store.has(eventId!)?json(store.get(eventId!)):json({},404);
  if(method==='POST'){const id=String(body.id),event={...body,id,etag:'"v1"',status:'confirmed'} as Event;store.set(id,event);return json(event);}
  return json({},400);
};
const draft=(fields:Record<string,string>):Interpretation=>({kind:'draft',draft:{type:'calendar.create',fields}});
const say=(e:ConversationEngine,text:string)=>e.respond(c,{id:`ce-${seq++}`,text,kind:'text',receivedAt:new Date('2026-12-01T12:00:00Z')});
async function start(corpus:Array<{text:string;gemini:Interpretation}>) {
  script=new ScriptedInterpreter(corpus);
  const oauth=new CalendarOAuth(adapter(db),{clientId:'test',clientSecret:'synthetic',redirectUri:'http://localhost:3000/oauth/calendar/callback',encryptionKey:Buffer.alloc(32,8).toString('base64')},new GoogleHttp(fetcher,async()=>{}));
  const extras=parseExtraCalendars(`Facultad:timed=${FAC},Familia=${FAM}`);
  const calendar=new CalendarService(oauth,extras,parseWritableCalendars('Facultad',extras));
  await asUser(adapter(db),ownerA,client=>client.query('INSERT INTO nexo.calendar_connections(owner_id,credentials,expires_at) VALUES($1,$2,$3)',[ownerA,oauth.cipher.encrypt(ownerA,{access:'synthetic-access',refresh:'synthetic-refresh'}),new Date(Date.now()+3600000)]));
  return new ConversationEngine(adapter(db),script,calendar,{llmBudgetTokens:100,now:()=>new Date('2026-12-01T12:00:00Z')});
}
beforeEach(async()=>{
  db=new PGlite();await migrate(db);await seed(db);calls=[];stores={primary:new Map(),[FAC]:new Map(),[FAM]:new Map()};
  await db.exec(`UPDATE nexo.send_budgets SET limit_micros=1000000;UPDATE nexo.usage_budgets SET limit_amount=1000000;UPDATE nexo.assistant_settings SET timezone='${zone}'`);
  await db.exec(`INSERT INTO nexo.usage_budgets(owner_id,metric,unit,limit_amount) SELECT owner_id,'llm_tokens','tokens',100000 FROM (VALUES(NULL::uuid),('${ownerA}'::uuid)) owners(owner_id)`);
  await new EventRepository(adapter(db)).accept([input('ce-seed','123456789','text')]);
  const conv=(await db.query<{id:string;identity_id:string}>('SELECT id,identity_id FROM nexo.conversations WHERE owner_id=$1',[ownerA])).rows[0]!;
  c={userId:ownerA,conversationId:conv.id,identityId:conv.identity_id};
});
afterEach(async()=>{await db.close();});

describe('validateCalendarKind y resolveExamDay',()=>{
  it.each([['final','Agendá Final Prueba Nexo el 10/12 a las 9'],['final','es un final'],['final','agendá en el final de Física una nota'],['final','Agendá final de Física'],['parcial','Agendá Parcial Química el 11/12'],['entrega','Agendá Entrega Prueba en la facu'],['cursada','Agendá Cursada Prueba lunes y miércoles'],['final','el final es al final del día']])('T-050: %s vale en «%s»',(kind,text)=>{
    expect(validateCalendarKind({kind,kindEvidence:kind},text).kind).toBe(kind);
    expect(validateCalendarKind({kind,_categoryApplied:'otro',_kindDenied:kind},text)).not.toHaveProperty('_kindDenied');
  });
  it.each([['final','agendá cena al final del día'],['final','agendá la final del mundial'],['final','reunión a finales de mes'],['final','pago final de mes'],['final','no es un final'],['parcial','trabajo de tiempo parcial'],['entrega','tengo que entregar algo'],['final','finalizar informe']])('T-050: %s no vale en «%s»',(kind,text)=>{
    expect(validateCalendarKind({kind,kindEvidence:kind},text)).toMatchObject({kind:'otro',_kindDenied:kind});
  });
  it('T-050: la frase en vivo propone Facultad en rojo',async()=>{
    const when={start:'2026-12-10T09:00:00-03:00',end:'2026-12-10T10:00:00-03:00',timezone:zone};
    const e=await start([{text:'Agendá Final Prueba Nexo el 10/12 a las 9',gemini:draft({title:'Final Prueba Nexo',kind:'final',kindEvidence:'Final',...when})}]);
    expect(JSON.stringify(await say(e,'Agendá Final Prueba Nexo el 10/12 a las 9'))).toContain('Final Prueba Nexo · Facultad · rojo');
  });
  it('T-050: «es un final» mueve la propuesta de Principal a Facultad y se crea en rojo',async()=>{
    const when={start:'2026-12-10T09:00:00-03:00',end:'2026-12-10T10:00:00-03:00',timezone:zone};
    const e=await start([{text:'agendá Física el 10/12 a las 9',gemini:draft({title:'Física',kind:'otro',...when})},{text:'es un final',gemini:{kind:'correct',fields:{kind:'final'}}}]);
    expect(JSON.stringify(await say(e,'agendá Física el 10/12 a las 9'))).toContain('Física · Principal');
    expect(JSON.stringify(await say(e,'es un final'))).toContain('Física · Facultad · rojo');
    await say(e,'sí');
    const post=calls.find(x=>x.method==='POST');expect(post).toMatchObject({calendar:FAC,body:{colorId:'11'}});
  });
  it('la cita se valida contra el mensaje y no contra el título',()=>{
    expect(validateCalendarKind({title:'Final X',kind:'final',kindEvidence:'final'},'agendá el final de X')).toMatchObject({kind:'final',kindEvidence:'final'});
    const denied=validateCalendarKind({title:'Final X',kind:'final',kindEvidence:'final'},'agendá algo de X');
    expect(denied).toMatchObject({kind:'otro',_kindDenied:'final'});expect(denied).not.toHaveProperty('kindEvidence');
    expect(validateCalendarKind({kind:'final',kindEvidence:'final'},'agendá al final del mes').kind).toBe('otro');
    expect(validateCalendarKind({kind:'social',kindEvidence:'x'},'cena').kind).toBe('social');
  });
  it('un tipo ya validado no pide evidencia de nuevo (N7)',()=>{
    const out=validateCalendarKind({title:'Examen de Física 3',kind:'final',kindEvidence:'cita falsa',_categoryApplied:'final'},'ponelo en verde');
    expect(out).toMatchObject({kind:'final'});expect(out).not.toHaveProperty('kindEvidence');
  });
  it('día sin hora queda pendiente; «todo el día» o una hora lo resuelven',()=>{
    expect(resolveExamDay({title:'P',day:'2026-12-11'},'agendá el parcial')).toHaveProperty('day','2026-12-11');
    expect(resolveExamDay({title:'P',day:'2026-12-11'},'Todo el día')).toMatchObject({start:'2026-12-11',end:'2026-12-12',allDay:'true'});
    const timed=resolveExamDay({day:'2026-12-11',start:'2026-12-11T09:00:00-03:00',end:'2026-12-11T11:00:00-03:00'},'a las 9');
    expect(timed).not.toHaveProperty('day');
  });
});

describe('motor con Calendar simulado',()=>{
  it('final con evidencia: Facultad y rojo, POST con colorId; B1: corregir hora o color conserva tipo y calendario',async()=>{
    const e=await start([
      {text:'agendá el final de Física 3 el 10/12 a las 9',gemini:draft({title:'Examen de Física 3',kind:'final',kindEvidence:'final',start:'2026-12-10T09:00:00-03:00',end:'2026-12-10T11:00:00-03:00',timezone:zone})},
      {text:'cambiá la hora a las 10',gemini:{kind:'correct',fields:{start:'2026-12-10T10:00:00-03:00',end:'2026-12-10T12:00:00-03:00'}}},
      {text:'poné verde',gemini:{kind:'correct',fields:{color:'verde',kind:'final',kindEvidence:'inventada'}}},
    ]);
    const preview=await say(e,'agendá el final de Física 3 el 10/12 a las 9');
    expect(preview).toContain('Examen de Física 3 · Facultad · rojo');expect(preview).not.toContain(FAC);expect(calls).toHaveLength(0);
    expect(await say(e,'cambiá la hora a las 10')).toContain('Examen de Física 3 · Facultad · rojo');
    expect(await say(e,'poné verde')).toContain('Examen de Física 3 · Facultad · verde');
    expect(await say(e,'sí')).toContain('Facultad');
    const post=calls.find(call=>call.method==='POST')!;
    expect(post.calendar).toBe(FAC);expect(post.body).toMatchObject({colorId:'2',start:{dateTime:'2026-12-10T10:00:00-03:00'}});
    expect(script.calls).toBe(3);
  });
  it('sin la palabra en el mensaje queda en otro, en Principal, y la vista previa lo dice',async()=>{
    const text='agendá lo de Física 3 el 10/12 a las 9';
    const e=await start([{text,gemini:draft({title:'Final de Física 3',kind:'final',kindEvidence:'final',start:'2026-12-10T09:00:00-03:00',end:'2026-12-10T10:00:00-03:00',timezone:zone})}]);
    const preview=await say(e,text);
    expect(preview).toContain('Final de Física 3 · Principal');expect(preview).toContain('Tipo: otro');expect(preview).not.toContain('Facultad');
    await say(e,'sí');expect(calls.find(call=>call.method==='POST')!.calendar).toBe('primary');
  });
  it('parcial sin hora pregunta la hora; «todo el día» crea el evento de día completo con fin exclusivo',async()=>{
    const text='agendá el parcial de Análisis el 11/12';
    const e=await start([
      {text,gemini:draft({title:'Parcial de Análisis',kind:'parcial',kindEvidence:'parcial',day:'2026-12-11',timezone:zone})},
      {text:'todo el día',gemini:{kind:'correct',fields:{allDay:'true'}}},
    ]);
    expect(await say(e,text)).toContain('¿A qué hora es? Si no sabés, decime “todo el día”.');
    expect(await say(e,'sí')).toContain('¿A qué hora es?');expect(calls).toHaveLength(0);
    const preview=await say(e,'todo el día');
    expect(preview).toContain('Parcial de Análisis · Facultad · naranja');expect(preview).toContain('2026-12-12 (fin exclusivo)');
    await say(e,'sí');
    expect(calls.find(call=>call.method==='POST')!).toMatchObject({calendar:FAC,body:{colorId:'6',start:{date:'2026-12-11'},end:{date:'2026-12-12'}}});
  });
  it('cursada recurrente: la vista previa dice días, hora y cantidad, y el POST lleva la RRULE armada por el código',async()=>{
    const text='agendá cursada de Física lunes y miércoles de 14 a 16 hasta el 18/12';
    const e=await start([{text,gemini:draft({title:'Cursada de Física',kind:'cursada',kindEvidence:'cursada',start:'2026-12-02T14:00:00-03:00',end:'2026-12-02T16:00:00-03:00',repeatDays:'mi,lu',repeatUntil:'2026-12-18',timezone:zone})}]);
    const preview=await say(e,text);
    expect(preview).toContain('Cursada de Física · Facultad · azul');expect(preview).toContain('Se repite: miércoles y lunes de 14:00 a 16:00, hasta el 18/12 (');expect(preview).toContain(' clases)');
    await say(e,'sí');
    const post=calls.find(call=>call.method==='POST')!;
    expect(post.calendar).toBe(FAC);expect(post.body).toMatchObject({colorId:'9'});
    expect(post.body.recurrence).toEqual(['RRULE:FREQ=WEEKLY;BYDAY=WE,MO;UNTIL=20261219T025959Z']);
  });
  it('Familia se rechaza sin llamar a Google',async()=>{
    const text='agendá cena en familia mañana a las 10';
    const e=await start([{text,gemini:draft({title:'Cena',calendar:'Familia',start:'2026-12-02T10:00:00-03:00',end:'2026-12-02T11:00:00-03:00',timezone:zone})}]);
    expect(await say(e,text)).toContain('No escribo en el calendario Familia');
    expect(calls).toHaveLength(0);
  });
});
