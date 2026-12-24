import { PGlite } from '@electric-sql/pglite';
import { afterAll,beforeAll,beforeEach,describe,expect,it,vi } from 'vitest';
import { adapter,migrate,ownerA,seed } from './helpers/database.js';
import { ScriptedInterpreter } from './helpers/scripted-llm.js';
import { TUE } from './fixtures/agenda-corpus.js';
import { ConversationEngine } from '../src/assistant/conversation.js';
import { asksToDeleteEvents } from '../src/assistant/agenda.js';
import { agendaSchema } from '../src/assistant/gemini.js';
import type { ActionPort,AssistantContext,Interpretation } from '../src/assistant/contracts.js';

const zone='America/Argentina/Cordoba';
const agenda=(certeza:'alta'|'baja'='baja'):Interpretation=>({kind:'agenda',periodo:{tipo:'fechas',desde:'2026-11-24',hasta:'2026-12-14'},tipos:[],destino:'calendar',certeza});
const WORK='Eliminame todos los eventos de trabajo hasta el lunes 14 de diciembre';

describe('T-048 B: deleting events never ends in an agenda read (simulated Gemini, PGlite)',()=>{
  let db:PGlite,ctx:AssistantContext,seq=0;
  const calendar=vi.fn(async()=>({status:'ok' as const,text:'- Evento sintético',stored:'ref'}));
  const execute=vi.fn(async()=>({text:'Acción confirmada.'}));
  const engine=(llm:ScriptedInterpreter)=>new ConversationEngine(adapter(db),llm,{queryResult:calendar,execute} as unknown as ActionPort,
    {now:()=>new Date(TUE),llmBudgetTokens:100});
  const say=(e:ConversationEngine,text:string)=>e.respond(ctx,{text,id:`del-${seq++}`,kind:'text',receivedAt:new Date(TUE)});
  const agendaLlm=(certeza:'alta'|'baja'='baja')=>new ScriptedInterpreter([],()=>agenda(certeza));
  beforeAll(async()=>{
    db=new PGlite();await migrate(db);await seed(db);
    await db.exec(`INSERT INTO nexo.usage_budgets(owner_id,metric,unit,limit_amount) SELECT owner_id,'llm_tokens','tokens',1000000 FROM (VALUES(NULL::uuid),('${ownerA}'::uuid)) owners(owner_id)`);
    const row=(await db.query<{id:string;identity_id:string}>(`INSERT INTO nexo.conversations(owner_id,identity_id) SELECT owner_id,id FROM nexo.channel_identities WHERE owner_id=$1 RETURNING id,identity_id`,[ownerA])).rows[0]!;
    ctx={userId:ownerA,conversationId:row.id,identityId:row.identity_id};
    await db.query('UPDATE nexo.assistant_settings SET timezone=$1',[zone]);
  });
  beforeEach(async()=>{await db.exec("UPDATE nexo.assistant_operations SET status='cancelled' WHERE status='pending'");
    // Each test starts without a live proposal: the previous turns are closed.
    await db.exec("UPDATE nexo.assistant_turns SET reply_text='listo'");calendar.mockClear();execute.mockClear();});
  afterAll(async()=>{await db.close();});

  it('the model returning kind agenda for the live phrase does not show or propose the agenda',async()=>{
    for(const certeza of ['baja','alta'] as const) {
      const llm=agendaLlm(certeza);
      const reply=await say(engine(llm),WORK);
      expect(reply).not.toMatch(/Entendí que querés ver|¿es así|Evento sintético|No tengo nada pendiente/i);
      expect(reply).toMatch(/no borr/i);
      expect(reply).toMatch(/título/i);
      expect(reply).toMatch(/fecha/i);
      expect(llm.calls).toBe(1);
      expect(calendar).not.toHaveBeenCalled();
      expect(execute).not.toHaveBeenCalled();
      // A following «sí» finds nothing to run.
      expect(await say(engine(new ScriptedInterpreter([],()=>({kind:'reply',text:'ok'}))),'sí')).toMatch(/nada pendiente/i);
    }
  });
  it('the legacy query shapes are covered too',async()=>{
    const llm=new ScriptedInterpreter([],()=>({kind:'query',query:{type:'calendar.list',fields:{start:'2026-11-24T00:00:00-03:00',end:'2026-12-15T00:00:00-03:00'}}}));
    const reply=await say(engine(llm),'Borrame todos los eventos de trabajo hasta el 14 de diciembre');
    expect(reply).toMatch(/no borr/i);
    expect(calendar).not.toHaveBeenCalled();
  });
  it('a normal agenda request still reads the agenda',async()=>{
    const reply=await say(engine(agendaLlm('alta')),'qué tengo esta semana');
    expect(calendar).toHaveBeenCalled();
    expect(reply).toContain('Evento sintético');
  });
  it.each(['¿qué eventos se cancelaron?','qué tengo después de cancelar el gimnasio','no borres nada, mostrame la agenda',
    'No quiero borrar nada, mostrame mis eventos de esta semana','mostrame la agenda sin borrar nada','qué tengo hoy'])('no false positive: %s',async text=>{
    expect(asksToDeleteEvents(text)).toBe(false);
    await say(engine(agendaLlm('alta')),text);
    expect(calendar).toHaveBeenCalled();
  });
  it.each(['Eliminame todos los eventos de trabajo hasta el lunes 14 de diciembre','borrá el evento del gimnasio','Quiero eliminar los eventos de trabajo',
    'sacá las reuniones de esta semana','Podés cancelar mis eventos de la semana que viene?','por favor quitame el evento de mañana',
    'No, quiero eliminar todos los eventos de trabajo','necesito que borres los turnos de diciembre'])('detects a deletion request: %s',text=>{
    expect(asksToDeleteEvents(text)).toBe(true);
  });
  it('the instruction sent to Gemini says deleting is a draft, not an agenda',async()=>{
    const src=(await import('node:fs')).readFileSync(new URL('../src/assistant/gemini.ts',import.meta.url),'utf8');
    expect(src).toMatch(/borrar, eliminar, sacar, quitar o cancelar eventos no es agenda/);
    expect(agendaSchema).toBeTruthy();
  });

  describe('«No» to the agenda question',()=>{
    const propose=async()=>{
      const llm=agendaLlm('baja');
      const reply=await say(engine(llm),'qué tengo del 24 al 30 de noviembre');
      expect(reply).toMatch(/¿es así\?/);
    };
    it('a bare «no» invites to clarify and kills the proposal',async()=>{
      await propose();
      const llm=new ScriptedInterpreter([]);
      const reply=await say(engine(llm),'No');
      expect(reply).not.toMatch(/nada pendiente/i);
      expect(reply).toMatch(/aclar|decime/i);
      expect(llm.calls).toBe(0);
      expect(await say(engine(new ScriptedInterpreter([],()=>({kind:'reply',text:'ok'}))),'sí')).toMatch(/nada pendiente/i);
      expect(calendar).not.toHaveBeenCalled();
    });
    it('«no, quiero eliminar…» is a new request, not a refusal',async()=>{
      await propose();
      const llm=agendaLlm('baja');
      const reply=await say(engine(llm),'No, quiero eliminar todos los eventos de trabajo hasta el 14 de diciembre');
      expect(llm.calls).toBe(1);
      expect(reply).toMatch(/no borr/i);
      expect(reply).not.toMatch(/Entendí que querés ver la agenda/);
      expect(execute).not.toHaveBeenCalled();
    });
    it('«no, quiero ver la semana que viene» is interpreted as a new request',async()=>{
      await propose();
      const llm=new ScriptedInterpreter([],()=>({kind:'reply',text:'nuevo pedido'}));
      expect(await say(engine(llm),'No, quiero ver la semana que viene')).toBe('nuevo pedido');
      expect(llm.calls).toBe(1);
    });
    it('«no» with nothing pending stays the same',async()=>{
      expect(await say(engine(new ScriptedInterpreter([])),'No')).toBe('No tengo nada pendiente.');
    });
    it('«no» to a pending draft still cancels it',async()=>{
      const draft=new ScriptedInterpreter([],()=>({kind:'draft',draft:{type:'calendar.create',fields:{title:'Dentista',start:'2026-11-25T10:00:00-03:00',end:'2026-11-25T11:00:00-03:00'}}} as Interpretation));
      await say(engine(draft),'agendá dentista mañana a las 10');
      expect(await say(engine(new ScriptedInterpreter([])),'No')).toBe('Listo, cancelé la propuesta.');
    });
  });
});
