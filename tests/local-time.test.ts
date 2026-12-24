import { PGlite } from '@electric-sql/pglite';
import { afterEach,beforeEach,describe,expect,it } from 'vitest';
import { adapter,migrate,ownerA,ownerB,seed } from './helpers/database.js';
import { input } from './helpers/transport.js';
import { EventRepository } from '../src/repositories/events.js';
import { ConversationEngine } from '../src/assistant/conversation.js';
import type { ActionDraft,ActionPort,AssistantContext,CalendarQuery,Interpretation,LlmInput,LlmPort } from '../src/assistant/contracts.js';
import { RemindersService } from '../src/reminders/service.js';
import { DailySummary } from '../src/automations/summary.js';
import { localContext,localIso } from '../src/automations/time.js';

/**
 * Production case of 2026-11-19: at 21:07 in Córdoba it is already 00:07 UTC of the 20th. The model got «now» in UTC,
 * took its wall clock as local and appended -03:00: «en 3 minutos» became 20/11 00:10 (three hours late) and «mañana»
 * became Saturday 21. The clock is fixed here at that exact instant.
 */
const NOW=new Date('2026-11-20T00:07:44.365Z');
const TZ='America/Argentina/Cordoba';

/** Behaves like the model did in production: reads the wall clock of «now», adds minutes and keeps (or invents) the offset. */
function naive(now:string,minutes:number):string {
  const m=/^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.\d{1,3})?(Z|[+-]\d{2}:\d{2})$/.exec(now)!;
  return new Date(Date.parse(`${m[1]}Z`)+minutes*60000).toISOString().slice(0,19)+(m[2]==='Z'?'-03:00':m[2]);
}
const offsetOf=(now:string)=>now.slice(-6);
const dateOf=(day:string|undefined)=>day!.split(' ')[1]!;

let db:PGlite,ctx:AssistantContext,seen:LlmInput[],next:(input:LlmInput)=>Interpretation;
const queries:CalendarQuery[]=[];const executed:ActionDraft[]=[];
const calendar:ActionPort={
  queryResult:async(_c,_x,query)=>{queries.push(query);return {status:'ok',text:'No hay eventos en ese intervalo.',stored:'No hay eventos en ese intervalo.'};},
  execute:async(_c,draft)=>{executed.push(draft);return {text:'Evento creado.'};},
};
function engine() {
  return new ConversationEngine(adapter(db),{interpret:async(i:LlmInput)=>{seen.push(i);return next(i);}} as LlmPort,calendar,
    {reminders:new RemindersService(adapter(db),()=>NOW),llmBudgetTokens:100,now:()=>NOW});
}
let seq=0;
const say=(e:ConversationEngine,text:string)=>e.respond(ctx,{id:`lt-${seq++}`,text,kind:'text',receivedAt:NOW});

beforeEach(async()=>{
  db=new PGlite();await migrate(db);await seed(db);seen=[];queries.length=0;executed.length=0;
  await db.exec(`UPDATE nexo.send_budgets SET limit_micros=1000000;UPDATE nexo.usage_budgets SET limit_amount=1000000`);
  await db.exec(`INSERT INTO nexo.usage_budgets(owner_id,metric,unit,limit_amount) SELECT owner_id,'llm_tokens','tokens',100000 FROM (VALUES(NULL::uuid),('${ownerA}'::uuid),('${ownerB}'::uuid)) owners(owner_id)`);
  await db.exec(`UPDATE nexo.assistant_settings SET timezone='${TZ}'`);
  await new EventRepository(adapter(db)).accept([input('lt-window','123456789','text')]);
  const conversation=(await db.query<{id:string;identity_id:string}>('SELECT id,identity_id FROM nexo.conversations WHERE owner_id=$1',[ownerA])).rows[0]!;
  ctx={userId:ownerA,conversationId:conversation.id,identityId:conversation.identity_id};
});
afterEach(async()=>{await db.close();});

describe('local time near UTC midnight (21:07 in Córdoba = 00:07 UTC of the next day)',()=>{
  it('builds the local context: wall clock with offset, today and tomorrow in the user zone',()=>{
    expect(localContext(NOW,TZ)).toEqual({now:'2026-11-19T21:07:44-03:00',today:'jueves 2026-11-19',tomorrow:'viernes 2026-11-20'});
    expect(localIso(new Date('2026-07-01T12:00:00Z'),'Europe/Madrid')).toBe('2026-07-01T14:00:00+02:00');
    expect(localIso(new Date('2026-07-01T12:00:00Z'),'Asia/Kolkata')).toBe('2026-07-01T17:30:00+05:30');
    // What production sent before the fix, and what the model made of it.
    expect(naive(NOW.toISOString(),3)).toBe('2026-11-20T00:10:44-03:00');
  });

  it('the model never gets UTC: «now» is the local wall clock, today is Thursday 19 and tomorrow Friday 20',async()=>{
    next=()=>({kind:'reply',text:'Bien, ¿vos?'});
    await say(engine(),'Buenas nexo cómo estás?');
    expect(seen[0]).toMatchObject({timezone:TZ,now:'2026-11-19T21:07:44-03:00',today:'jueves 2026-11-19',tomorrow:'viernes 2026-11-20'});
    expect(seen[0]!.now.endsWith('Z')).toBe(false);
  });

  it('relative reminder «haceme acordar en 3 min» is 19/11 21:10, not 20/11 00:10',async()=>{
    next=i=>({kind:'draft',draft:{type:'reminder.create',fields:{title:'Sacar la pizza',due:naive(i.now,3)}}});
    const e=engine();
    const preview=await say(e,'haceme acordar en 3 min de sacar la pizza');
    expect(preview).toContain('19/11/2026, 21:10');
    expect(preview).not.toContain('20/11/2026');
    expect(await say(e,'sí')).toContain('jueves 19/11, 21:10');
    const due=(await db.query<{due_at:Date}>('SELECT due_at FROM nexo.reminders')).rows[0]!.due_at;
    expect(new Date(due).toISOString()).toBe('2026-11-20T00:10:44.000Z');
  });

  it('absolute reminders: «mañana a las 9» and a date without time are Friday 20 at 09:00 local',async()=>{
    next=i=>({kind:'draft',draft:{type:'reminder.create',fields:{title:'Llamar al dentista',due:`${dateOf(i.tomorrow)}T09:00:00${offsetOf(i.now)}`}}});
    const e=engine();
    expect(await say(e,'recordame mañana a las 9 llamar al dentista')).toContain('20/11/2026, 09:00');
    await say(e,'sí');
    next=i=>({kind:'draft',draft:{type:'reminder.create',fields:{title:'Pagar la luz',due:dateOf(i.tomorrow)}}});
    expect(await say(e,'recordame mañana pagar la luz')).toContain('viernes 20/11, 09:00');
    await say(e,'sí');
    const rows=(await db.query<{due_at:Date}>('SELECT due_at FROM nexo.reminders ORDER BY created_at')).rows.map(r=>new Date(r.due_at).toISOString());
    expect(rows).toEqual(['2026-11-20T12:00:00.000Z','2026-11-20T12:00:00.000Z']);
  });

  it('«¿qué tengo que hacer mañana?» queries Friday 20, not Saturday 21',async()=>{
    next=i=>({kind:'query',query:{type:'calendar.list',fields:{start:`${dateOf(i.tomorrow)}T00:00:00${offsetOf(i.now)}`,end:`2026-11-21T00:00:00${offsetOf(i.now)}`}}});
    await say(engine(),'Que tengo que hacer mañana?');
    expect(queries).toHaveLength(1);
    expect(new Date(queries[0]!.fields.start!).toISOString()).toBe('2026-11-20T03:00:00.000Z');
    expect(new Date(queries[0]!.fields.end!).toISOString()).toBe('2026-11-21T03:00:00.000Z');
    expect(queries[0]!.fields.timezone).toBe(TZ);
  });

  it('Calendar (stage 5): «mañana a las 10» creates the event on Friday 20 at 10:00 local; «en una hora» is 22:07 today',async()=>{
    next=i=>({kind:'draft',draft:{type:'calendar.create',fields:{title:'Turno médico',start:`${dateOf(i.tomorrow)}T10:00:00${offsetOf(i.now)}`,end:`${dateOf(i.tomorrow)}T11:00:00${offsetOf(i.now)}`}}});
    const e=engine();
    const preview=await say(e,'agendá turno médico mañana a las 10 por una hora');
    expect(preview).toContain('20/11/2026, 10:00');
    await say(e,'sí');
    next=i=>({kind:'draft',draft:{type:'calendar.create',fields:{title:'Llamada',start:naive(i.now,60),end:naive(i.now,90)}}});
    expect(await say(e,'agendá una llamada en una hora por media hora')).toContain('19/11/2026, 22:07');
    await say(e,'sí');
    expect(executed.map(d=>new Date(d.fields.start!).toISOString())).toEqual(['2026-11-20T13:00:00.000Z','2026-11-20T01:07:44.000Z']);
  });

  it('daily summary: the first message at 21:07 belongs to Thursday 19; Friday starts at 00:00 local, not at 21:00',async()=>{
    const summary=new DailySummary(adapter(db));
    expect(await summary.forFirstMessage(ownerA,NOW)).toContain('jueves 19/11');
    expect(await summary.forFirstMessage(ownerA,new Date('2026-11-20T00:30:00Z'))).toBeUndefined();   // 21:30 Thursday
    expect(await summary.forFirstMessage(ownerA,new Date('2026-11-20T02:59:00Z'))).toBeUndefined();   // 23:59 Thursday
    expect(await summary.forFirstMessage(ownerA,new Date('2026-11-20T03:01:00Z'))).toContain('viernes 20/11'); // 00:01 Friday
    expect((await db.query('SELECT last_summary_on::text d FROM nexo.assistant_settings WHERE owner_id=$1',[ownerA])).rows[0]).toEqual({d:'2026-11-20'});
  });
});
