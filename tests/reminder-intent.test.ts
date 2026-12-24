import { PGlite } from '@electric-sql/pglite';
import { afterEach,beforeEach,describe,expect,it } from 'vitest';
import { adapter,migrate,ownerA,ownerB,seed } from './helpers/database.js';
import { input } from './helpers/transport.js';
import { EventRepository } from '../src/repositories/events.js';
import { alarmNote,asksAlarm,ConversationEngine } from '../src/assistant/conversation.js';
import type { AssistantContext,Interpretation,LlmInput,LlmPort } from '../src/assistant/contracts.js';
import { HybridMemory } from '../src/assistant/memory.js';
import { RemindersService } from '../src/reminders/service.js';
import { readFileSync } from 'node:fs';

/**
 * Production 2026-11-20 17:31: «recordame en 35 minutos sacar la ropa del lavarropas» got the memory help text
 * («Puedo recordar preferencias…») because a deterministic memory rule matched /^recorda/ before the model ran.
 * Reminder requests must reach the model; only «recordá que + dato o preferencia» is memory.
 */
const NOW=new Date('2026-11-20T20:31:00.000Z');   // 17:31 in Córdoba
let db:PGlite,ctx:AssistantContext,calls:LlmInput[];
let seq=0;

function engine() {
  // Stands in for the model: a reminder draft at 18:06 local (the real model resolves the time from `now`).
  const llm={interpret:async(i:LlmInput):Promise<Interpretation>=>{calls.push(i);
    if(/lo del parcial/.test(i.text))return {kind:'clarify',question:'¿Cuándo querés que te avise?'};
    // T-042: «recordá que…» with nothing storable now reaches the model (one call), which has no nickname or routine to propose.
    if(/el cielo es azul/.test(i.text))return {kind:'reply',text:'Está bien, el cielo es azul.'};
    if(/^mejor/.test(i.text))return {kind:'correct',fields:{due:'2026-11-20T18:16:00-03:00'}};
    return {kind:'draft',draft:{type:'reminder.create',fields:{title:'Aviso',due:'2026-11-20T18:06:00-03:00',hasTime:'true'}}};}} as LlmPort;
  return new ConversationEngine(adapter(db),llm,undefined,
    {memory:new HybridMemory({now:()=>NOW}),reminders:new RemindersService(adapter(db),()=>NOW),llmBudgetTokens:100,now:()=>NOW});
}
const say=(e:ConversationEngine,text:string)=>e.respond(ctx,{id:`ri-${seq++}`,text,kind:'text',receivedAt:NOW});

beforeEach(async()=>{
  db=new PGlite();await migrate(db);await seed(db);calls=[];
  await db.exec(`UPDATE nexo.send_budgets SET limit_micros=1000000;UPDATE nexo.usage_budgets SET limit_amount=1000000`);
  await db.exec(`INSERT INTO nexo.usage_budgets(owner_id,metric,unit,limit_amount) SELECT owner_id,'llm_tokens','tokens',100000 FROM (VALUES(NULL::uuid),('${ownerA}'::uuid),('${ownerB}'::uuid)) owners(owner_id)`);
  await db.exec(`UPDATE nexo.assistant_settings SET timezone='America/Argentina/Cordoba'`);
  await new EventRepository(adapter(db)).accept([input('ri-window','123456789','text')]);
  const conversation=(await db.query<{id:string;identity_id:string}>('SELECT id,identity_id FROM nexo.conversations WHERE owner_id=$1',[ownerA])).rows[0]!;
  ctx={userId:ownerA,conversationId:conversation.id,identityId:conversation.identity_id};
});
afterEach(async()=>{await db.close();});

describe('reminder, alarm or memory: «recordame…» never falls into the memory help',()=>{
  const reminders=[
    'recordame en 35 minutos sacar la ropa del lavarropas',
    'Recordame mañana a las 9 llamar al dentista',
    'recordarme el viernes pagar la luz',
    'acordame en una hora de apagar el horno',
    'haceme acordar en 3 min de sacar la pizza',
    'avisame a las 18 que salga para el gimnasio',
    'programá un aviso para el lunes a las 8',
  ];
  for(const text of reminders) it(`«${text}» → reminder preview`,async()=>{
    const reply=await say(engine(),text);
    expect(calls).toHaveLength(1);
    expect(reply).toContain('programar un recordatorio por WhatsApp');
    expect(reply).not.toContain('Puedo recordar preferencias');
    expect(reply).not.toContain(alarmNote);
  });

  const alarms=['poné una alarma para las 7','poneme una alarma para las 7','ponme una alarma para las 7','alarma en 20 minutos','despertame a las 8'];
  for(const text of alarms) it(`«${text}» → reminder preview that says, once, it is not a phone alarm`,async()=>{
    const reply=await say(engine(),text);
    expect(calls).toHaveLength(1);
    expect(reply).toContain('programar un recordatorio por WhatsApp');
    expect(reply.split(alarmNote)).toHaveLength(2);
  });

  it('the alarm note survives a correction and the reminder is created after «sí»',async()=>{
    const e=engine();
    await say(e,'poné una alarma para las 7');
    expect((await say(e,'mejor a las 18:06')).split(alarmNote)).toHaveLength(2);
    expect(await say(e,'sí')).toContain('te voy a avisar por WhatsApp');
    expect((await db.query('SELECT count(*)::int n FROM nexo.reminders')).rows[0]).toEqual({n:1});
  });

  const notAlarms=['recordame revisar la alarma de la casa a las 8','recordame cambiarle la pila a la alarma el sábado','recordame pagar la alarma para la casa el lunes'];
  for(const text of notAlarms) it(`«${text}» → reminder preview without the alarm note («alarma» is part of the title)`,async()=>{
    const reply=await say(engine(),text);
    expect(reply).toContain('programar un recordatorio por WhatsApp');
    expect(reply).not.toContain(alarmNote);
  });

  it('asksAlarm: only setting an alarm or being woken up',()=>{
    for(const t of ['poné una alarma para las 7','Poneme la alarma a las 6','ponme una alarma en 10 minutos','programá una alarma para mañana',
      'alarma en 20 minutos','Alarma para las 7','quiero una alarma a las 7','despertame a las 8','podés despertarme mañana a las 6?'])expect(asksAlarm(t)).toBe(true);
    for(const t of ['recordame revisar la alarma de la casa a las 8','la alarma del auto suena sola','recordame comprar un despertador',
      'cancelá el recordatorio de la alarma','recordame pagar la alarma para la casa el lunes'])expect(asksAlarm(t)).toBe(false);
  });

  it('a new reminder does not inherit the alarm note of the previous proposal',async()=>{
    const e=engine();
    expect((await say(e,'poné una alarma para las 7')).split(alarmNote)).toHaveLength(2);
    expect(await say(e,'recordame en 35 minutos sacar la ropa')).not.toContain(alarmNote);
  });

  const forModel=['borrá el recordatorio del dentista','eliminá la alarma de las 7','olvidá ese aviso','borrá ese evento',
    'corregí el recordatorio del dentista a las 10','actualizá el aviso de mañana a las 9','corregí la alarma para las 6'];
  for(const text of forModel) it(`«${text}» reaches the model (not a saved preference or datum)`,async()=>{
    const reply=await say(engine(),text);
    expect(calls).toHaveLength(1);
    expect(reply).not.toContain('Decime qué preferencia o dato querés borrar');
    expect(reply).not.toContain('Puedo recordar preferencias');
  });

  it('memory still deletes a saved preference: «borrá esa preferencia»',async()=>{
    const e=engine();
    await say(e,'recordá que prefiero que me tutees');
    expect(await say(e,'borrá esa preferencia')).toContain('borré esa preferencia');
    expect(calls).toHaveLength(0);
  });
  it('memory still corrects a datum: «corregí mi mascota es Luna»',async()=>{
    await say(engine(),'corregí mi mascota es Luna');
    expect((await db.query("SELECT value FROM nexo.assistant_memories WHERE owner_id=$1 AND topic='mascota'",[ownerA])).rows[0]).toEqual({value:'Luna'});
    expect(calls).toHaveLength(0);
  });
  it('the style of reminders is a preference: «borrá el estilo de recordatorios» stays in memory',async()=>{
    const e=engine();
    await say(e,'recordá que prefiero recordatorios breves');
    expect((await db.query("SELECT count(*)::int n FROM nexo.assistant_memories WHERE owner_id=$1 AND topic='reminder.style'",[ownerA])).rows[0]).toEqual({n:1});
    expect(await say(e,'borrá el estilo de recordatorios')).toContain('borré esa preferencia');
    expect((await db.query("SELECT count(*)::int n FROM nexo.assistant_memories WHERE owner_id=$1 AND topic='reminder.style'",[ownerA])).rows[0]).toEqual({n:0});
    expect(calls).toHaveLength(0);
  });
  it('a memory word without a match still gets the memory help: «borrá el color favorito»',async()=>{
    expect(await say(engine(),'borrá el color favorito')).toContain('Decime qué preferencia o dato querés borrar');
    expect(calls).toHaveLength(0);
  });

  it('the pg_net wake waits up to 60 s (cold start of Render free takes ~27 s)',()=>{
    const sql=readFileSync(new URL('../supabase/cron/stage8_schedule.sql',import.meta.url),'utf8');
    expect(sql).toContain('timeout_milliseconds:=60000');
    expect(sql).not.toContain('timeout_milliseconds:=10000');
  });

  it('«recordá que prefiero que me tutees» is memory: saved, no model call, no reminder',async()=>{
    const reply=await say(engine(),'recordá que prefiero que me tutees');
    expect(calls).toHaveLength(0);
    expect(reply).not.toContain('recordatorio');
    expect((await db.query("SELECT count(*)::int n FROM nexo.assistant_memories WHERE owner_id=$1 AND category='preference'",[ownerA])).rows[0]).toEqual({n:1});
    expect((await db.query('SELECT count(*)::int n FROM nexo.reminders')).rows[0]).toEqual({n:0});
  });

  it('«recordá que …» without a storable datum still gets the memory help, not a reminder',async()=>{
    expect(await say(engine(),'recordá que el cielo es azul')).toContain('Puedo recordar preferencias');
    expect(calls).toHaveLength(1);
  });

  it('«recordame lo del parcial» (no date or time) reaches the model, which asks when; nothing is scheduled',async()=>{
    const reply=await say(engine(),'recordame lo del parcial');
    expect(calls).toHaveLength(1);
    expect(reply).toContain('¿Cuándo querés que te avise?');
    expect((await db.query('SELECT count(*)::int n FROM nexo.assistant_operations')).rows[0]).toEqual({n:0});
  });

  it('the system instruction states the rules: reminders and alarms as WhatsApp reminders, «recordá que» as memory, no date → clarify',()=>{
    const prompt=readFileSync(new URL('../src/assistant/gemini.ts',import.meta.url),'utf8');
    for(const fragment of ['«haceme acordar»','«poné», «poneme» o «ponme una alarma para las 7»','«despertame a las 8»',
      'Nexo no hace sonar alarmas del celular','«Recordá que» + un dato o preferencia','«recordame lo del parcial»','devolvé clarify'])
      expect(prompt).toContain(fragment);
  });
});
