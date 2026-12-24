import { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'node:fs';
import { afterEach,beforeEach,describe,expect,it } from 'vitest';
import { adapter,migrate,ownerA,ownerB,seed } from './helpers/database.js';
import { input } from './helpers/transport.js';
import { EventRepository } from '../src/repositories/events.js';
import { changesReminder,ConversationEngine,mentionsTime,reminderFields } from '../src/assistant/conversation.js';
import type { AssistantContext,Interpretation,LlmInput,LlmPort } from '../src/assistant/contracts.js';
import { HybridMemory } from '../src/assistant/memory.js';
import { RemindersService } from '../src/reminders/service.js';

/** Live tests 2026-11-21 (19:36 in Córdoba): «en tres semanas» took the current hour; «pasá el parcial una semana más
 * tarde» answered with the reminder list; the preview showed the internal reminder id. */
const NOW=new Date('2026-11-21T22:36:00.000Z');   // sábado 21/11 19:36 in Córdoba
const TZ='America/Argentina/Cordoba';
let db:PGlite,ctx:AssistantContext,calls:LlmInput[],next:(i:LlmInput)=>Interpretation;
let seq=0;
const engine=()=>new ConversationEngine(adapter(db),{interpret:async(i:LlmInput)=>{calls.push(i);return next(i);}} as LlmPort,undefined,
  {memory:new HybridMemory({now:()=>NOW}),reminders:new RemindersService(adapter(db),()=>NOW),llmBudgetTokens:100,now:()=>NOW});
const say=(e:ConversationEngine,text:string)=>e.respond(ctx,{id:`rt-${seq++}`,text,kind:'text',receivedAt:NOW});
const dueOf=async(title:string)=>new Date((await db.query<{due_at:Date}>('SELECT due_at FROM nexo.reminders WHERE title=$1',[title])).rows[0]!.due_at).toISOString();
const create=(title:string,due:string,hasTime?:string):Interpretation=>({kind:'draft',draft:{type:'reminder.create',fields:{title,due,...(hasTime?{hasTime}:{})}}});

beforeEach(async()=>{
  db=new PGlite();await migrate(db);await seed(db);calls=[];
  await db.exec(`UPDATE nexo.send_budgets SET limit_micros=1000000;UPDATE nexo.usage_budgets SET limit_amount=1000000`);
  await db.exec(`INSERT INTO nexo.usage_budgets(owner_id,metric,unit,limit_amount) SELECT owner_id,'llm_tokens','tokens',100000 FROM (VALUES(NULL::uuid),('${ownerA}'::uuid),('${ownerB}'::uuid)) owners(owner_id)`);
  await db.exec(`UPDATE nexo.assistant_settings SET timezone='${TZ}'`);
  await new EventRepository(adapter(db)).accept([input('rt-window','123456789','text')]);
  const conversation=(await db.query<{id:string;identity_id:string}>('SELECT id,identity_id FROM nexo.conversations WHERE owner_id=$1',[ownerA])).rows[0]!;
  ctx={userId:ownerA,conversationId:conversation.id,identityId:conversation.identity_id};
});
afterEach(async()=>{await db.close();});

describe('date without a time → 09:00 (explicit hasTime from the model; text is only the backup)',()=>{
  // What the model returns for each phrase; for «en tres semanas» it used the current hour in production.
  const cases:Array<[string,string,string,string]>=[
    ['el parcial es en tres semanas','2026-12-12T19:36:00-03:00','false','2026-12-12T12:00:00.000Z'],   // 09:00
    ['el parcial es el 12 a las 19 hs','2026-12-12T19:00:00-03:00','true','2026-12-12T22:00:00.000Z'],
    ['recordame mañana 8am llamar al banco','2026-11-22T08:00:00-03:00','true','2026-11-22T11:00:00.000Z'],
    ['recordame el viernes a la noche sacar la basura','2026-11-27T21:00:00-03:00','true','2026-11-28T00:00:00.000Z'],
  ];
  for(const [text,due,hasTime,stored] of cases) it(`«${text}» with hasTime=${hasTime} → ${stored}`,async()=>{
    next=()=>create('R',due,hasTime);const e=engine();
    await say(e,text);await say(e,'sí');
    expect(await dueOf('R')).toBe(stored);
  });
  for(const [text,due,,stored] of cases) it(`«${text}» without hasTime: the text decides (backup) → ${stored}`,async()=>{
    next=()=>create('R',due);const e=engine();
    await say(e,text);await say(e,'sí');
    expect(await dueOf('R')).toBe(stored);
  });
  it('hasTime="false" wins even if the text mentions a time elsewhere, and the preview never shows hasTime',async()=>{
    next=()=>create('R','2026-12-12T19:36:00-03:00','false');
    const preview=await say(engine(),'el parcial (de 19 a 21) es en tres semanas');
    expect(preview).toContain('sábado 12/12, 09:00');expect(preview).not.toMatch(/hasTime|true|false/);
  });
  it('mentionsTime: times of day yes, plain days and periods no',()=>{
    for(const t of ['a las 19','para las 13','19 hs','19:30','8am','8 pm','en 20 minutos','dentro de una hora','a la noche','esta tarde','al mediodía','a la medianoche',
      'a las ocho','a la una','tipo las 9'])expect(mentionsTime(t)).toBe(true);
    for(const t of ['en tres semanas','el viernes','mañana','el 12','avisame 15 minutos antes del turno','en 3 días','la semana que viene',
      'recordame las 3 entregas del viernes','revisá las 2 notas el lunes'])expect(mentionsTime(t)).toBe(false);
  });
  it('a correction that does not touch the date keeps the confirmed hour (review 0205c7a, blocker 1)',async()=>{
    next=i=>/un día antes/.test(i.text)?{kind:'correct',fields:{before:'1440'}}:create('Parcial','2026-12-12T19:00:00-03:00','true');
    const e=engine();
    expect(await say(e,'el parcial es el 12 a las 19 hs')).toContain('sábado 12/12, 19:00');
    const corrected=await say(e,'avisame un día antes');
    expect(corrected).toContain('sábado 12/12, 19:00');expect(corrected).not.toContain('09:00');
    await say(e,'sí');
    expect(await dueOf('Parcial')).toBe('2026-12-12T22:00:00.000Z');
  });
  it('a correction that brings a date without a time still goes to 09:00',async()=>{
    next=i=>/el 13/.test(i.text)?{kind:'correct',fields:{due:'2026-12-13T19:36:00-03:00',hasTime:'false'}}:create('Parcial','2026-12-12T19:00:00-03:00','true');
    const e=engine();
    await say(e,'el parcial es el 12 a las 19 hs');
    expect(await say(e,'mejor el 13')).toContain('domingo 13/12, 09:00');
  });
});

describe('active reminders in context; a list request for an edit gets one follow-up call',()=>{
  async function seedReminders(n:number) {
    const ids:string[]=[];
    for(let i=0;i<n;i++) {
      const id=(await db.query<{id:string}>(`INSERT INTO nexo.reminders(owner_id,source,title,due_at) VALUES($1,'manual',$2,$3::timestamptz) RETURNING id`,
        [ownerA,`Tarea ${i+1}`,new Date(NOW.getTime()+(i+1)*86400000)])).rows[0]!.id;
      await db.query(`INSERT INTO nexo.reminder_notifications(owner_id,reminder_id,minutes_before,notify_at,body) VALUES($1,$2,0,$3::timestamptz,'x')`,[ownerA,id,new Date(NOW.getTime()+(i+1)*86400000)]);
      ids.push(id);
    }
    return ids;
  }
  it('the model gets up to 10 active reminders (soonest first) with reminderId, title, local due and offsets',async()=>{
    await seedReminders(12);
    next=()=>({kind:'reply',text:'ok'});
    await say(engine(),'hola');
    expect(calls[0]!.reminders).toHaveLength(10);
    expect(calls[0]!.reminders![0]).toMatchObject({title:'Tarea 1',due:'2026-11-22T19:36:00-03:00',before:'0'});
  });
  it('editing the 12th of 12 (not in the first 10): the first call asks for the list, the follow-up resolves the update',async()=>{
    const ids=await seedReminders(12);const target=ids[11]!;
    next=i=>i.reminders?.some(r=>r.reminderId===target)
      ?{kind:'draft',draft:{type:'reminder.update',fields:{reminderId:target,due:'2026-12-10T19:36:00-03:00',hasTime:'true'}}}
      :{kind:'query',query:{type:'reminder.list',fields:{}}};
    const preview=await say(engine(),'pasá la tarea 12 una semana más tarde');
    expect(calls).toHaveLength(2);
    expect(calls[0]!.reminders).toHaveLength(10);
    expect(calls[1]!.reminders).toHaveLength(12);
    expect(calls[1]!.note).toContain('No pidas reminder.list');
    expect(preview).toContain('Preparé una propuesta para modificar un recordatorio');
    expect(preview).toContain('Tarea 12');
    expect(preview).not.toContain(target);
    expect(preview).not.toContain('Recordatorio:');
  });
  it('a real list request («qué recordatorios tengo») makes a single call and shows the list',async()=>{
    await seedReminders(2);
    next=()=>({kind:'query',query:{type:'reminder.list',fields:{}}});
    expect(await say(engine(),'qué recordatorios tengo?')).toContain('Tarea 1');
    expect(calls).toHaveLength(1);
  });
  it('if the follow-up still asks for the list, the list is the answer (no loop)',async()=>{
    await seedReminders(2);
    next=()=>({kind:'query',query:{type:'reminder.list',fields:{}}});
    expect(await say(engine(),'cancelá la tarea 2')).toContain('Tarea 2');
    expect(calls).toHaveLength(2);
  });
  it('changesReminder: move, change, add or cancel; not a plain question',()=>{
    for(const t of ['pasá el parcial una semana más tarde','movelo al lunes','cancelá el recordatorio','borralo','cambiá la hora','agregale un aviso','postergalo'])expect(changesReminder(t)).toBe(true);
    for(const t of ['qué recordatorios tengo?','mostrame mis recordatorios','hola'])expect(changesReminder(t)).toBe(false);
  });
  it('the follow-up stays under the 24 KB input cap with 50 long reminders and a long history',async()=>{
    const ids:string[]=[];
    for(let i=0;i<50;i++) {
      ids.push((await db.query<{id:string}>(`INSERT INTO nexo.reminders(owner_id,source,title,due_at) VALUES($1,'manual',$2,$3::timestamptz) RETURNING id`,
        [ownerA,`Tarea ${i+1} ${'x'.repeat(110)}`,new Date(NOW.getTime()+(i+1)*3600000)])).rows[0]!.id);
    }
    const target=ids[13]!;
    next=i=>/^relleno/.test(i.text)?{kind:'reply',text:'r'.repeat(990)}
      :i.reminders?.some(r=>r.reminderId===target)?{kind:'draft',draft:{type:'reminder.update',fields:{reminderId:target,due:'2026-12-10T19:36:00-03:00',hasTime:'true',before:'0'}}}
      :{kind:'query',query:{type:'reminder.list',fields:{}}};
    const e=engine();
    for(let k=0;k<6;k++)await say(e,`relleno ${k} ${'y'.repeat(900)}`);
    calls=[];
    const preview=await say(e,'pasá la tarea 14 una semana más tarde');
    expect(calls).toHaveLength(2);
    expect(Buffer.byteLength(JSON.stringify(calls[1]))).toBeLessThanOrEqual(22000);
    expect(calls[1]!.reminders!.length).toBeGreaterThanOrEqual(14);
    expect(preview).toContain('Preparé una propuesta para modificar un recordatorio');
  });
});

describe('moving an existing reminder keeps its hour; 09:00 only for new ones (live test B5, 2026-11-21)',()=>{
  async function parcial() {
    const id=(await db.query<{id:string}>(`INSERT INTO nexo.reminders(owner_id,source,title,due_at) VALUES($1,'manual','Parcial','2026-12-12T22:36:00Z') RETURNING id`,[ownerA])).rows[0]!.id;
    await db.query(`INSERT INTO nexo.reminder_notifications(owner_id,reminder_id,minutes_before,notify_at,body) VALUES($1,$2,7200,'2026-12-07T22:36:00Z','x'),($1,$2,1440,'2026-12-11T22:36:00Z','x')`,[ownerA,id]);
    return id;
  }
  const variants:Array<[string,Record<string,string>]>=[
    ['a date with hasTime="false"',{due:'2026-12-19',hasTime:'false'}],
    ['a date without hasTime',{due:'2026-12-19'}],
    ['the date with the current hour and hasTime="false"',{due:'2026-12-19T22:00:00-03:00',hasTime:'false'}],
  ];
  for(const [label,fields] of variants) it(`«pasá el parcial una semana más tarde» with ${label} → 19/12 19:36`,async()=>{
    const id=await parcial();
    next=()=>({kind:'draft',draft:{type:'reminder.update',fields:{reminderId:id,...fields}}});
    const e=engine();
    const preview=await say(e,'pasá el parcial una semana más tarde');
    expect(preview).toContain('Se programa para: sábado 19/12, 19:36');
    expect(preview).toContain('Fecha: 19/12/2026, 19:36');
    expect(preview).not.toContain('09:00');expect(preview).not.toContain('2026-12-19');
    expect(await say(e,'sí')).toContain('sábado 19/12, 19:36');
    expect(await dueOf('Parcial')).toBe('2026-12-19T22:36:00.000Z');
    expect((await db.query("SELECT count(*)::int n FROM nexo.reminder_notifications WHERE status='pending'")).rows[0]).toEqual({n:2});
  });
  it('an explicit new hour on an update is used as given («pasalo al 19 a las 10»)',async()=>{
    const id=await parcial();
    next=()=>({kind:'draft',draft:{type:'reminder.update',fields:{reminderId:id,due:'2026-12-19T10:00:00-03:00',hasTime:'true'}}});
    expect(await say(engine(),'pasalo al 19 a las 10')).toContain('sábado 19/12, 10:00');
  });
  it('a new reminder with a date only shows «Fecha: 12/12/2026» and is scheduled at 09:00',async()=>{
    next=()=>create('Parcial','2026-12-12','false');
    const preview=await say(engine(),'el parcial es en tres semanas');
    expect(preview).toContain('Fecha: 12/12/2026');expect(preview).not.toContain('2026-12-12');
    expect(preview).toContain('sábado 12/12, 09:00');
  });
});

describe('previews and alarm titles',()=>{
  it('the update preview never shows the internal reminder id (it stays in the stored history)',async()=>{
    const id=(await db.query<{id:string}>(`INSERT INTO nexo.reminders(owner_id,source,title,due_at) VALUES($1,'manual','Parcial','2026-12-12T22:36:00Z') RETURNING id`,[ownerA])).rows[0]!.id;
    await db.query(`INSERT INTO nexo.reminder_notifications(owner_id,reminder_id,minutes_before,notify_at,body) VALUES($1,$2,7200,'2026-12-07T22:36:00Z','x')`,[ownerA,id]);
    next=()=>({kind:'draft',draft:{type:'reminder.update',fields:{reminderId:id,before:'7200,1440'}}});
    const e=engine();
    const preview=await say(e,'avisame también un día antes');
    expect(preview).toContain('modificar un recordatorio');expect(preview).not.toContain(id);expect(preview).not.toContain('Recordatorio:');
    expect(await say(e,'sí')).toContain('Actualicé el recordatorio');
    const stored=(await db.query<{reply_text:string}>('SELECT reply_text FROM nexo.assistant_turns ORDER BY sequence DESC LIMIT 1')).rows[0]!.reply_text;
    expect(stored).toContain(`[ref recordatorio: ${id}]`);
  });
  it('a generic alarm title takes the hour: «Alarma de las 7», «Alarma de las 7:30»; a specific title is kept',()=>{
    expect(reminderFields({title:'Alarma',due:'2026-11-22T07:00:00-03:00',hasTime:'true'},'poné una alarma para las 7',TZ).title).toBe('Alarma de las 7');
    expect(reminderFields({title:'despertador',due:'2026-11-22T07:30:00-03:00'},'despertame a las 7:30',TZ).title).toBe('Alarma de las 7:30');
    expect(reminderFields({title:'Alarma',due:'2026-11-22T13:00:00-03:00'},'alarma para las 13',TZ).title).toBe('Alarma de las 13');
    expect(reminderFields({title:'Tomar la pastilla',due:'2026-11-22T07:00:00-03:00'},'poné una alarma para las 7 para tomar la pastilla',TZ).title).toBe('Tomar la pastilla');
    expect(reminderFields({title:'Alarma',due:'2026-11-22T08:00:00-03:00'},'recordame revisar la alarma a las 8',TZ).title).toBe('Alarma');
  });
  it('«poné una alarma para las 7» end to end: title «Alarma de las 7» in the preview and the stored reminder',async()=>{
    next=()=>create('Alarma','2026-11-22T07:00:00-03:00','true');
    const e=engine();
    expect(await say(e,'poné una alarma para las 7')).toContain('Título: Alarma de las 7');
    await say(e,'sí');
    expect(await dueOf('Alarma de las 7')).toBe('2026-11-22T10:00:00.000Z');
  });
  it('«Alarma de las 7» follows a corrected hour: «mejor a las 8» → «Alarma de las 8» (review 0205c7a, blocker 2)',async()=>{
    next=i=>/a las 8/.test(i.text)?{kind:'correct',fields:{due:'2026-11-22T08:00:00-03:00',hasTime:'true'}}:create('Alarma','2026-11-22T07:00:00-03:00','true');
    const e=engine();
    await say(e,'poné una alarma para las 7');
    const corrected=await say(e,'mejor a las 8');
    expect(corrected).toContain('Título: Alarma de las 8');expect(corrected).not.toContain('Alarma de las 7');
    await say(e,'sí');
    expect(await dueOf('Alarma de las 8')).toBe('2026-11-22T11:00:00.000Z');
  });
});

describe('«avisame 15 minutos antes del turno del médico» (no «agendá», no date or time)',()=>{
  it('reaches the model (not memory, no time inferred); per the instruction the model asks when the appointment is',async()=>{
    next=()=>({kind:'clarify',question:'¿Cuándo es el turno del médico?'});
    const reply=await say(engine(),'avisame 15 minutos antes del turno del médico');
    expect(calls).toHaveLength(1);
    expect(reply).toBe('¿Cuándo es el turno del médico?');
    expect((await db.query('SELECT count(*)::int n FROM nexo.assistant_operations')).rows[0]).toEqual({n:0});
    expect((await db.query('SELECT count(*)::int n FROM nexo.reminders')).rows[0]).toEqual({n:0});
  });
  it('the instruction routes it: event in history → calendar.update with agentReminders, otherwise clarify; «agendá» is always Calendar',()=>{
    const prompt=readFileSync(new URL('../src/assistant/gemini.ts',import.meta.url),'utf8');
    for(const fragment of ['«Avisame N antes de» un evento o turno sin fecha ni hora','calendar.update con agentReminders','devolvé clarify preguntando cuándo es',
      'Los pedidos para agendar («agendá», «agendame», «creá un evento»','son siempre calendar.create, aunque digan «con aviso»',
      'hasTime es "true" solo si el usuario dijo una hora','nunca uses la hora actual','nunca pidas la lista para editar','«Alarma de las H»'])
      expect(prompt).toContain(fragment);
  });
});
