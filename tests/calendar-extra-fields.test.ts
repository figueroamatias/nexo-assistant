import { PGlite } from '@electric-sql/pglite';
import { afterEach,beforeEach,describe,expect,it,vi } from 'vitest';
import { adapter,migrate,ownerA,ownerB,seed } from './helpers/database.js';
import { input } from './helpers/transport.js';
import { EventRepository } from '../src/repositories/events.js';
import { ConversationEngine } from '../src/assistant/conversation.js';
import type { ActionDraft,ActionPort,AssistantContext,Interpretation,LlmInput,LlmPort } from '../src/assistant/contracts.js';

/**
 * Live test 2026-11-21: «borrá el evento prueba de aviso» answered «El borrador contiene datos inválidos». Replaying the
 * case with real Gemini and synthetic data, the instruction of 0205c7a sometimes adds `timezone` to calendar.delete
 * (only eventId is allowed). Extra fields on delete/update are now dropped and logged by name; the preview shows the
 * real event read from Calendar by eventId.
 */
const NOW=new Date('2026-11-22T01:26:00.000Z');
let db:PGlite,ctx:AssistantContext,next:(i:LlmInput)=>Interpretation;
const executed:ActionDraft[]=[];const prepared:ActionDraft[]=[];
// Stands in for Google Calendar: the real event behind eventId «ev-real».
const calendar:ActionPort={
  prepare:async(_c,_x,draft)=>{prepared.push(draft);return {...draft,fields:{...draft.fields,_etag:'e1',_summary:'Prueba de aviso — sábado 21/11, 22:35 a 23:05'}};},
  execute:async(_c,draft)=>{executed.push(draft);return {text:'Eliminé el evento.'};},
  // Deterministic lookup by title over a fake agenda (the real one calls the Calendar API in that range).
  find:async(_c,_x,title,start,end)=>{
    searches.push({title,start,end});
    const plain=(v:string)=>v.normalize('NFD').replace(/\p{M}/gu,'').toLowerCase();
    return agenda.filter(e=>!title||plain(e.title).includes(plain(title)));
  },
};
const searches:Array<{title:string;start:string;end:string}>=[];
let agenda:Array<{eventId:string;title:string;when:string}>=[];
let seq=0;
const engine=(log=vi.fn())=>new ConversationEngine(adapter(db),{interpret:async(i:LlmInput)=>next(i)} as LlmPort,calendar,{llmBudgetTokens:100,now:()=>NOW,log});
const say=(e:ConversationEngine,text:string)=>e.respond(ctx,{id:`cx-${seq++}`,text,kind:'text',receivedAt:NOW});

beforeEach(async()=>{
  db=new PGlite();await migrate(db);await seed(db);executed.length=0;prepared.length=0;searches.length=0;agenda=[{eventId:'ev-real',title:'Prueba de aviso',when:'sábado 21/11, 22:35 a 23:05'}];
  await db.exec(`UPDATE nexo.send_budgets SET limit_micros=1000000;UPDATE nexo.usage_budgets SET limit_amount=1000000`);
  await db.exec(`INSERT INTO nexo.usage_budgets(owner_id,metric,unit,limit_amount) SELECT owner_id,'llm_tokens','tokens',100000 FROM (VALUES(NULL::uuid),('${ownerA}'::uuid),('${ownerB}'::uuid)) owners(owner_id)`);
  await db.exec(`UPDATE nexo.assistant_settings SET timezone='America/Argentina/Cordoba'`);
  await new EventRepository(adapter(db)).accept([input('cx-window','123456789','text')]);
  const conversation=(await db.query<{id:string;identity_id:string}>('SELECT id,identity_id FROM nexo.conversations WHERE owner_id=$1',[ownerA])).rows[0]!;
  ctx={userId:ownerA,conversationId:conversation.id,identityId:conversation.identity_id};
});
afterEach(async()=>{await db.close();});

describe('extra fields from the model on Calendar delete/update',()=>{
  it('delete with timezone, title and agentReminders: dropped and logged by name; the preview shows the real event',async()=>{
    const log=vi.fn();
    next=()=>({kind:'draft',draft:{type:'calendar.delete',fields:{eventId:'ev-real',timezone:'America/Argentina/Cordoba',title:'Otro título inventado',agentReminders:'15'}}});
    const e=engine(log);
    const preview=await say(e,'borrá el evento prueba de aviso');
    expect(preview).toContain('Preparé una propuesta para eliminar un evento de Google Calendar');
    expect(preview).toContain('Actual: Prueba de aviso — sábado 21/11, 22:35 a 23:05');
    expect(preview).not.toContain('Otro título inventado');
    expect(preview).not.toContain('ev-real');expect(preview).not.toContain('Identificador del evento');
    expect(preview).not.toContain('datos inválidos');
    expect(prepared[0]!.fields).toEqual({eventId:'ev-real'});
    expect(log).toHaveBeenCalledWith({code:'draft_fields_rejected',type:'calendar.delete',fields:['timezone','title','agentReminders']});
    // Field names only: no value ever reaches the log.
    expect(JSON.stringify(log.mock.calls)).not.toMatch(/Otro título|Cordoba|ev-real|"15"/);
    expect(await say(e,'sí')).toContain('Eliminé el evento');
    expect(Object.keys(executed[0]!.fields).filter(k=>!k.startsWith('_'))).toEqual(['eventId']);
  });

  it('update with unknown fields (hasTime, due): dropped and logged; allowed ones (start, end, timezone, agentReminders) kept',async()=>{
    const log=vi.fn();
    next=()=>({kind:'draft',draft:{type:'calendar.update',fields:{eventId:'ev-real',start:'2026-11-21T23:00:00-03:00',end:'2026-11-21T23:30:00-03:00',
      timezone:'America/Argentina/Cordoba',agentReminders:'15',hasTime:'true',due:'2026-11-21T23:00:00-03:00'}}});
    const preview=await say(engine(log),'pasá el evento prueba de aviso a las 23');
    expect(preview).toContain('Preparé una propuesta para modificar un evento de Google Calendar');
    expect(preview).toContain('Actual: Prueba de aviso');
    expect(Object.keys(prepared[0]!.fields).sort()).toEqual(['agentReminders','end','eventId','start','timezone']);
    expect(log).toHaveBeenCalledWith({code:'draft_fields_rejected',type:'calendar.update',fields:['hasTime','due']});
  });

  it('other drafts keep rejecting unknown fields (and log only their names)',async()=>{
    const log=vi.fn();
    next=()=>({kind:'draft',draft:{type:'gmail.send',fields:{to:'a@example.test',subject:'Hola',body:'x',cc:'b@example.test'}}});
    expect(await say(engine(log),'mandale un mail a a@example.test')).toContain('El borrador contiene datos inválidos');
    expect(log).toHaveBeenCalledWith({code:'draft_fields_rejected',type:'gmail.send',fields:['cc']});
    expect(JSON.stringify(log.mock.calls)).not.toContain('b@example.test');
  });
});

describe('event changes without eventId: deterministic lookup by title (live test 2026-11-21, C4)',()=>{
  const del=(fields:Record<string,string>):Interpretation=>({kind:'draft',draft:{type:'calendar.delete',fields}});
  it('one match: preview of the real event (looked up today ±7 days), then deleted after «sí»',async()=>{
    next=()=>del({title:'prueba de aviso'});
    const e=engine();
    const preview=await say(e,'borrá el evento prueba de aviso');
    expect(searches).toHaveLength(1);
    expect(searches[0]!.title).toBe('prueba de aviso');
    expect((Date.parse(searches[0]!.end)-Date.parse(searches[0]!.start))/86400000).toBe(15);
    expect(prepared[0]!.fields).toEqual({eventId:'ev-real'});
    expect(preview).toContain('Actual: Prueba de aviso — sábado 21/11, 22:35 a 23:05');
    expect(preview).not.toContain('identificador');
    expect(await say(e,'sí')).toContain('Eliminé el evento');
  });
  it('a day mentioned narrows the lookup to that local day',async()=>{
    next=()=>del({title:'Prueba de aviso',start:'2026-11-21T00:00:00-03:00'});
    await say(engine(),'borrá el evento prueba de aviso del sábado');
    expect(searches[0]).toMatchObject({start:'2026-11-21T03:00:00.000Z',end:'2026-11-22T03:00:00.000Z'});
  });
  it('several matches: lists them (no ids shown) and asks which; the history keeps the references',async()=>{
    agenda=[{eventId:'ev-1',title:'Clase de inglés',when:'lunes 23/11, 18:00 a 19:00'},{eventId:'ev-2',title:'Clase de inglés',when:'miércoles 25/11, 18:00 a 19:00'}];
    next=()=>del({title:'clase de inglés'});
    const reply=await say(engine(),'borrá la clase de inglés');
    expect(reply).toBe('Encontré 2 eventos «clase de inglés» en tu agenda de esta semana:\n- Lunes 23/11, 18:00 a 19:00 · Clase de inglés\n- Miércoles 25/11, 18:00 a 19:00 · Clase de inglés\n¿Cuál?');
    expect(prepared).toHaveLength(0);
    const stored=(await db.query<{reply_text:string}>('SELECT reply_text FROM nexo.assistant_turns ORDER BY sequence DESC LIMIT 1')).rows[0]!.reply_text;
    expect(stored).toContain('[ref evento: ev-1]');expect(stored).toContain('[ref evento: ev-2]');
  });
  it('no match: «No encontré «X» en tu agenda de esta semana. ¿Qué día es?»',async()=>{
    next=()=>del({title:'cumpleaños de Juan'});
    expect(await say(engine(),'borrá el cumpleaños de Juan')).toBe('No encontré «cumpleaños de Juan» en tu agenda de esta semana. ¿Qué día es?');
    expect(prepared).toHaveLength(0);
    expect((await db.query('SELECT count(*)::int n FROM nexo.assistant_operations')).rows[0]).toEqual({n:0});
  });
  it('update without eventId uses the same lookup (today ±7 days, not the new start)',async()=>{
    next=()=>({kind:'draft',draft:{type:'calendar.update',fields:{title:'Prueba de aviso',start:'2026-11-30T23:00:00-03:00',end:'2026-11-30T23:30:00-03:00'}}});
    expect(await say(engine(),'pasá prueba de aviso al 30 a las 23')).toContain('Preparé una propuesta para modificar un evento');
    expect((Date.parse(searches[0]!.end)-Date.parse(searches[0]!.start))/86400000).toBe(15);
    expect(prepared[0]!.fields.eventId).toBe('ev-real');
  });
  it('backup: neither eventId nor title → one follow-up call with the agenda picks the event',async()=>{
    const calls:LlmInput[]=[];
    next=i=>{calls.push(i);return i.events?del({eventId:i.events[0]!.eventId}):del({});};
    const preview=await say(engine(),'borrá ese evento');
    expect(calls).toHaveLength(2);
    expect(calls[1]!.events).toEqual(agenda);expect(calls[1]!.note).toContain('calendar.delete');
    expect(preview).toContain('Actual: Prueba de aviso');
  });
  it('backup without a usable answer: the preview asks which event, never for an internal identifier',async()=>{
    next=()=>del({});
    const reply=await say(engine(),'borrá ese evento');
    expect(reply).toContain('¿Qué evento? Pedime la agenda de ese día y decime cuál.');
    expect(reply).not.toContain('identificador');
  });
});
