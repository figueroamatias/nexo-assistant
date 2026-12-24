import { PGlite } from '@electric-sql/pglite';
import { afterAll,beforeAll,beforeEach,describe,expect,it,vi } from 'vitest';
import { adapter,migrate,ownerA,ownerB,seed } from './helpers/database.js';
import { ScriptedInterpreter } from './helpers/scripted-llm.js';
import { memoryCorpus } from './fixtures/memory-corpus.js';
import { ConversationEngine,llmRateLimitedReply,purgeConversationContext } from '../src/assistant/conversation.js';
import { HybridMemory,MemoryService,memoryHelp,unsafeMemoryReply } from '../src/assistant/memory.js';
import { MAX_MODEL_MEMORIES,type ActionPort,type AssistantContext,type Interpretation,type LlmInput,type MemoryProposal } from '../src/assistant/contracts.js';
import { GeminiInterpreter,interpretationSchema } from '../src/assistant/gemini.js';
import { briefItem,describeItem,findAlias,formatValue,parseValue,topicOf,validateProposal,type Destinations,type MemoryItem } from '../src/assistant/memory-items.js';
import type { NotesService } from '../src/notes/service.js';
import { safeLogRecord } from '../src/logging.js';

const zone='America/Argentina/Cordoba';
const destinations:Destinations={calendars:['Principal','Facultad','Familia'],folder:async path=>path.toLowerCase()==='facultad/análisis 3'?'Facultad/Análisis 3':undefined};
const proposal=(over:Partial<MemoryProposal>={}):MemoryProposal=>({tipo:'alias',de:'la facu',a:'Facultad',destino:'calendar',cita:'la facu es el calendario Facultad',...over});

describe('memory items (pure)',()=>{
  it('formats, parses and revalidates the stored value of an alias and of a routine',()=>{
    const alias:MemoryItem={kind:'alias',alias:'la facu',target:'calendar',name:'Facultad'};
    const routine:MemoryItem={kind:'routine',day:'martes',time:'19:00',title:'Bian'};
    expect(formatValue(alias)).toBe('alias|la facu|calendar|Facultad');
    expect(formatValue(routine)).toBe('routine|martes|19:00|Bian');
    expect(parseValue(formatValue(alias))).toEqual(alias);
    expect(parseValue(formatValue(routine))).toEqual(routine);
    expect(parseValue('alias|Análisis 3|folder|Facultad/Análisis 3')).toEqual({kind:'alias',alias:'Análisis 3',target:'folder',name:'Facultad/Análisis 3'});
    for(const bad of ['','alias|x|calendar','alias|la facu|other|Facultad','alias|la facu|folder|../afuera','alias|la facu|folder|.oculta/x','alias|la facu|folder|a\\b',
      'alias||calendar|Facultad','routine|martes|7:00|Bian','routine|martes|25:00|Bian','routine|festivo|19:00|Bian','routine|martes|19:00|','routine|martes|19:00|a|b','nota|a|b|c'])
      expect(parseValue(bad),bad).toBeUndefined();
    expect(topicOf(alias).length).toBeLessThanOrEqual(80);
    expect(topicOf(alias)).toMatch(/^alias\.[a-f0-9]{12}$/);
    expect(topicOf(routine)).toMatch(/^routine\.[a-f0-9]{12}$/);
    // The same nickname for another target, or another slot for a routine, is another row; the same slot is the same row.
    expect(topicOf({...alias,target:'folder',name:'Facultad'})).not.toBe(topicOf(alias));
    expect(topicOf({...routine,time:'20:00'})).not.toBe(topicOf(routine));
    expect(topicOf({...routine,title:'Otra cosa'})).toBe(topicOf(routine));
  });
  it('describes in Spanish without internal keys or hashes',()=>{
    expect(describeItem({kind:'alias',alias:'la facu',target:'calendar',name:'Facultad'})).toBe('“la facu” es el calendario Facultad.');
    expect(describeItem({kind:'alias',alias:'Análisis 3',target:'folder',name:'Facultad/Análisis 3'})).toBe('“Análisis 3” es la carpeta Facultad/Análisis 3.');
    expect(describeItem({kind:'routine',day:'martes',time:'19:00',title:'Bian'})).toBe('Los martes a las 19:00: Bian.');
    expect(describeItem({kind:'routine',day:'sábado',time:'09:30',title:'Feria'})).toBe('Los sábados a las 09:30: Feria.');
    expect(briefItem({kind:'alias',alias:'la facu',target:'calendar',name:'Facultad'})).toBe('“la facu” = calendario Facultad');
  });
  it('finds a nickname as a whole word, without accents or case, and never inside another word',()=>{
    const items:MemoryItem[]=[{kind:'alias',alias:'facu',target:'calendar',name:'Facultad'},{kind:'alias',alias:'la facu',target:'calendar',name:'Familia'},
      {kind:'alias',alias:'Análisis 3',target:'folder',name:'Facultad/Análisis 3'},{kind:'alias',alias:'Análisis',target:'folder',name:'Otra'}];
    expect(findAlias(items,'agendá en LA FACU mañana','calendar')).toEqual({alias:'la facu',name:'Familia'});
    expect(findAlias(items,'apuntes de analisis 3','folder')).toEqual({alias:'Análisis 3',name:'Facultad/Análisis 3'});
    expect(findAlias(items,'apuntes de ANÁLISIS 3, ojo','folder')?.name).toBe('Facultad/Análisis 3');
    expect(findAlias(items,'qué tengo en la facultad','calendar')).toBeUndefined();
    expect(findAlias(items,'la facultades','calendar')).toBeUndefined();
    expect(findAlias(items,'apuntes de analisis 33','folder')?.alias).toBe('Análisis');
    expect(findAlias(items,'en la facu','folder')).toBeUndefined();
  });
  it('validates a proposal against the user words, the destination, the shape and safety',async()=>{
    const ok=await validateProposal(['Acordate de que la facu es el calendario Facultad'],proposal(),destinations);
    expect(ok).toEqual({item:{kind:'alias',alias:'la facu',target:'calendar',name:'Facultad'}});
    // The quote and the nickname must be the user's words, in the current or the corrected message.
    expect(await validateProposal(['Acordate de que la uni es importante'],proposal(),destinations)).toEqual({rejected:'cita'});
    expect(await validateProposal(['la facu es el calendario Facultad'],proposal({de:'la uni'}),destinations)).toEqual({rejected:'de'});
    expect(await validateProposal(['otro mensaje','agendá en la facu'],proposal({cita:'en la facu'}),destinations)).toMatchObject({item:{alias:'la facu'}});
    expect(await validateProposal(['la facu es el calendario Facultad'],proposal({a:'Universidad'}),destinations)).toEqual({rejected:'destino'});
    expect(await validateProposal(['la facu es el calendario Facultad'],proposal({destino:'carpeta'}),destinations)).toEqual({rejected:'destino'});
    expect(await validateProposal(['la facu es el calendario facultad'],proposal({a:'facultad'}),destinations)).toMatchObject({item:{name:'Facultad'}});
    expect(await validateProposal(['análisis 3 es la carpeta'],proposal({tipo:'alias',de:'análisis 3',a:'facultad/análisis 3',destino:'carpeta',cita:'análisis 3 es la carpeta'}),destinations))
      .toEqual({item:{kind:'alias',alias:'análisis 3',target:'folder',name:'Facultad/Análisis 3'}});
    expect(await validateProposal(['la facu es mi clave'],proposal({a:'Facultad',cita:'la facu es mi clave'}),destinations)).toEqual({rejected:'inseguro'});
    expect(await validateProposal(['la facu es el calendario Facultad'],proposal({de:'la | facu',cita:'la facu es el calendario'}),destinations)).toMatchObject({rejected:expect.stringMatching(/de|valor/)});
    const routine=(over:Partial<MemoryProposal>={}):MemoryProposal=>({tipo:'rutina',de:'los martes',dia:'martes',hora:'19',a:'Bian',cita:'los martes a las 19 es Bian',...over});
    const said=['Acordate de que los martes a las 19 es Bian'];
    expect(await validateProposal(said,routine(),destinations)).toEqual({item:{kind:'routine',day:'martes',time:'19:00',title:'Bian'}});
    expect(await validateProposal(said,routine({hora:'19:30'}),destinations)).toMatchObject({item:{time:'19:30'}});
    expect(await validateProposal(said,routine({hora:'25:00'}),destinations)).toEqual({rejected:'hora'});
    expect(await validateProposal(said,routine({hora:undefined}),destinations)).toEqual({rejected:'hora'});
    expect(await validateProposal(said,routine({dia:'feriado'}),destinations)).toEqual({rejected:'dia'});
    expect(await validateProposal(said,routine({dia:'jueves'}),destinations)).toEqual({rejected:'dia'});
    expect(await validateProposal(said,routine({a:'Bian|x'}),destinations)).toEqual({rejected:'valor'});
    expect(await validateProposal(['los martes a las 19 es la salud'],routine({a:'La salud',cita:'los martes a las 19 es la salud'}),destinations)).toEqual({rejected:'inseguro'});
  });
  it('the Gemini schema accepts a proposal on reply, correct and draft, and nothing else',()=>{
    const memoria=proposal();
    expect(interpretationSchema.safeParse({kind:'reply',text:'ok',memoria}).success).toBe(true);
    expect(interpretationSchema.safeParse({kind:'correct',fields:{title:'x'},memoria}).success).toBe(true);
    expect(interpretationSchema.safeParse({kind:'draft',draft:{type:'calendar.create',fields:{title:'x'}},memoria}).success).toBe(true);
    expect(interpretationSchema.safeParse({kind:'reply',text:'ok',memoria:{...memoria,extra:'x'}}).success).toBe(false);
    expect(interpretationSchema.safeParse({kind:'reply',text:'ok',memoria:{...memoria,tipo:'otra'}}).success).toBe(false);
    expect(interpretationSchema.safeParse({kind:'clarify',question:'?',memoria}).success).toBe(false);
    // The model cannot create a memory.save draft: only the backend does.
    expect(interpretationSchema.safeParse({kind:'draft',draft:{type:'memory.save',fields:{value:'alias|x|calendar|Facultad'}}}).success).toBe(false);
  });
});

describe('structured memory end to end (scripted Gemini, PGlite)',()=>{
  let db:PGlite,ctx:AssistantContext,ctxB:AssistantContext,seq=0,clock=new Date('2026-11-24T15:00:00Z');
  const logs:Record<string,unknown>[]=[];
  const execute=vi.fn<ActionPort['execute']>(async()=>({text:'Acción confirmada.'}));
  const folderExists=vi.fn(async(_c:unknown,_x:unknown,path:string)=>path==='Facultad/Análisis 3'?path:undefined);
  const memory=new HybridMemory({now:()=>clock});
  const service=()=>new MemoryService(adapter(db),memory,purgeConversationContext);
  const scripted=(fallback:(input:LlmInput)=>Interpretation=()=>({kind:'reply',text:'ok'}))=>new ScriptedInterpreter(memoryCorpus,fallback);
  const engine=(llm:{interpret:(input:LlmInput)=>Promise<Interpretation>},provider:ActionPort={execute})=>new ConversationEngine(adapter(db),llm,provider,{
    memory,calendarNames:['Principal','Facultad','Familia'],notes:{folderExists} as unknown as NotesService,now:()=>clock,llmBudgetTokens:100,log:entry=>logs.push(safeLogRecord(entry))});
  const say=(e:ConversationEngine,text:string,who:AssistantContext=ctx)=>{clock=new Date(clock.getTime()+1000);return e.respond(who,{text,id:`m-${seq++}`,kind:'text',receivedAt:clock});};
  const save=async(value:string,who:AssistantContext=ctx)=>{clock=new Date(clock.getTime()+1000);return service().save(who,{id:`s-${seq++}`,text:value,kind:'text',receivedAt:clock},value);};
  const rows=async(owner=ownerA)=>(await db.query<{topic:string;value:string}>('SELECT topic,value FROM nexo.assistant_memories WHERE owner_id=$1 ORDER BY value',[owner])).rows;
  const values=async(owner=ownerA)=>(await rows(owner)).map(r=>r.value);
  const pendingOps=async()=>(await db.query<{draft:{type:string;fields:Record<string,string>}}>("SELECT draft FROM nexo.assistant_operations WHERE status='pending'")).rows.map(r=>r.draft);
  beforeAll(async()=>{
    db=new PGlite();await migrate(db);await seed(db);
    await db.exec(`INSERT INTO nexo.usage_budgets(owner_id,metric,unit,limit_amount) SELECT owner_id,'llm_tokens','tokens',1000000 FROM (VALUES(NULL::uuid),('${ownerA}'::uuid),('${ownerB}'::uuid)) owners(owner_id)`);
    const open=async(owner:string)=>{
      const row=(await db.query<{id:string;identity_id:string}>(`INSERT INTO nexo.conversations(owner_id,identity_id) SELECT owner_id,id FROM nexo.channel_identities WHERE owner_id=$1 RETURNING id,identity_id`,[owner])).rows[0]!;
      return {userId:owner,conversationId:row.id,identityId:row.identity_id} satisfies AssistantContext;
    };
    ctx=await open(ownerA);ctxB=await open(ownerB);
    await db.query('UPDATE nexo.assistant_settings SET timezone=$1',[zone]);
  });
  beforeEach(async()=>{
    await db.exec('DELETE FROM nexo.assistant_memories;DELETE FROM nexo.memory_tombstones;DELETE FROM nexo.assistant_operations;DELETE FROM nexo.assistant_turns');
    execute.mockClear();folderExists.mockClear();logs.length=0;
  });
  afterAll(async()=>{await db.close();});

  describe('explicit «acordate de que…»',()=>{
    it('saves a routine and shows exactly what was saved and how to forget it, with one Gemini call',async()=>{
      const llm=scripted();
      const reply=await say(engine(llm),'Acordate de que los martes a las 19 es Bian');
      expect(await values()).toEqual(['routine|martes|19:00|Bian']);
      expect((await rows())[0]!.topic).toMatch(/^routine\.[a-f0-9]{12}$/);
      expect(reply).toBe('Listo, lo guardé: Los martes a las 19:00: Bian. Para olvidarlo: “olvidate de Bian”.');
      expect(llm.calls).toBe(1);
      // The routine never creates an event or a notice by itself.
      expect(execute).not.toHaveBeenCalled();
      expect(await pendingOps()).toEqual([]);
      expect((await db.query('SELECT count(*)::int AS n FROM nexo.reminders')).rows[0]).toEqual({n:0});
    });
    it('saves a calendar nickname and a folder nickname',async()=>{
      const llm=scripted();const e=engine(llm);
      expect(await say(e,'Acordate de que la facu es el calendario Facultad')).toBe('Listo, lo guardé: “la facu” es el calendario Facultad. Para olvidarlo: “olvidate de la facu”.');
      expect(await say(e,'Acordate de que Análisis 3 es la carpeta Facultad/Análisis 3')).toContain('“Análisis 3” es la carpeta Facultad/Análisis 3.');
      expect(await values()).toEqual(['alias|Análisis 3|folder|Facultad/Análisis 3','alias|la facu|calendar|Facultad']);
      expect(folderExists).toHaveBeenCalledTimes(1);
      const text=(await rows()).map(r=>r.value).join('\n');
      expect(text).not.toMatch(/@group\.calendar|@|\d{6,}/);
    });
    it('rejects sensitive values with the current message and never calls the model',async()=>{
      const llm=scripted();
      expect(await say(engine(llm),'Acordate de que mi teléfono es 3515550000')).toBe(unsafeMemoryReply);
      expect(await say(engine(llm),'Recordá que mi mail es alguien@example.com')).toBe(unsafeMemoryReply);
      expect(await say(engine(llm),'Acordate de que la clave del wifi es 1234')).toBe(unsafeMemoryReply);
      expect(llm.calls).toBe(0);expect(await rows()).toEqual([]);
    });
    it('discards a proposal whose quote is not in the user text, logging only the code',async()=>{
      const reply=await say(engine(scripted()),'Acordate de que la uni es importante');
      expect(reply).toBe(memoryHelp);expect(await rows()).toEqual([]);
      expect(logs).toContainEqual({code:'memory_proposal_rejected',rejection:'cita'});
      expect(JSON.stringify(logs)).not.toContain('uni');
    });
    it('discards a proposal whose destination does not exist, and one with an invalid hour',async()=>{
      const e=engine(scripted());
      expect(await say(e,'Acordate de que la uni es el calendario Universidad')).toContain('no encontré ese calendario ni esa carpeta');
      expect(await say(e,'Acordate de que los jueves es Yoga')).toBe(memoryHelp);
      expect(await rows()).toEqual([]);
      expect(logs.map(l=>l.rejection)).toEqual(['destino','hora']);
    });
    it('keeps the memory help when the model finds nothing to store',async()=>{
      const llm=scripted();
      expect(await say(engine(llm),'Acordate de que el cielo es azul')).toBe(memoryHelp);
      expect(llm.calls).toBe(1);expect(await rows()).toEqual([]);
    });
    it('on a rate limit nothing is saved and the limit message is shown',async()=>{
      const llm=new ScriptedInterpreter([],()=>{throw new Error('llm_rate_limited');});
      expect(await say(engine(llm),'Acordate de que la facu es el calendario Facultad')).toBe(llmRateLimitedReply);
      expect(await rows()).toEqual([]);
    });
    it('a proposal on an answer (no explicit request) saves nothing until the user says «sí»',async()=>{
      const llm=scripted();
      await say(engine(llm),'no, la facu es mi calendario Facultad');
      expect(await rows()).toEqual([]);
    });
  });

  describe('correction that reveals a nickname',()=>{
    const correct=async(llm=scripted())=>{
      const e=engine(llm);
      expect(await say(e,'Agendá Prueba Nexo mañana de 15 a 16')).toContain('Preparé una propuesta');
      const preview=await say(e,'no, en la facu');
      return {e,llm,preview};
    };
    it('asks only after the action ran, saves only with the second «sí», and the «sí» costs no model call',async()=>{
      const {e,llm,preview}=await correct();
      expect(preview).toContain('Preparé una propuesta');expect(preview).not.toContain('Lo recuerdo');
      expect((await pendingOps())[0]!.fields._remember).toBe('alias|la facu|calendar|Facultad');
      const done=await say(e,'sí');
      expect(done).toContain('Acción confirmada.');
      expect(done).toContain('¿Lo recuerdo para la próxima? “la facu” = calendario Facultad');
      expect(execute).toHaveBeenCalledTimes(1);
      expect(execute.mock.calls[0]![1].fields._remember).toBeUndefined();
      expect(await rows()).toEqual([]);
      expect((await pendingOps())).toEqual([{type:'memory.save',fields:{value:'alias|la facu|calendar|Facultad'}}]);
      const saved=await say(e,'sí');
      expect(saved).toBe('Listo, lo guardé: “la facu” es el calendario Facultad. Para olvidarlo: “olvidate de la facu”.');
      expect(await values()).toEqual(['alias|la facu|calendar|Facultad']);
      expect(llm.calls).toBe(2);expect(execute).toHaveBeenCalledTimes(1);
      expect(await pendingOps()).toEqual([]);
    });
    it('«no» declines without saving',async()=>{
      const {e}=await correct();await say(e,'sí');
      expect(await say(e,'no')).toBe('Listo, no lo guardo.');
      expect(await rows()).toEqual([]);expect(await pendingOps()).toEqual([]);
      expect(await say(e,'sí')).toBe('No tengo nada pendiente para confirmar.');
    });
    it('any other answer discards the proposal, is handled normally and saves nothing',async()=>{
      const {e,llm}=await correct();await say(e,'sí');
      const before=llm.calls;
      expect(await say(e,'qué hora es')).toBe('ok');
      expect(llm.calls).toBe(before+1);
      expect(await pendingOps()).toEqual([]);expect(await say(e,'sí')).toBe('No tengo nada pendiente para confirmar.');
      expect(await rows()).toEqual([]);
    });
    it('does not ask when the draft is cancelled',async()=>{
      const {e}=await correct();
      expect(await say(e,'cancelá')).toBe('Listo, cancelé la propuesta.');
      expect(await pendingOps()).toEqual([]);expect(await say(e,'sí')).toBe('No tengo nada pendiente para confirmar.');
      expect(execute).not.toHaveBeenCalled();expect(await rows()).toEqual([]);
    });
    it('works when the correction is a new draft instead of «correct»',async()=>{
      const e=engine(scripted());
      await say(e,'Agendá Prueba Nexo mañana de 15 a 16');
      expect(await say(e,'mejor en la facu, mañana de 16 a 17')).toContain('Preparé una propuesta');
      expect(await pendingOps()).toHaveLength(1);
      expect(await say(e,'sí')).toContain('“la facu” = calendario Facultad');
    });
    it('a quote the user never wrote is discarded without asking',async()=>{
      const e=engine(scripted());
      await say(e,'Agendá Prueba Nexo mañana de 15 a 16');
      await say(e,'no, en la otra');
      expect((await pendingOps())[0]!.fields._remember).toBeUndefined();
      expect(await say(e,'sí')).not.toContain('Lo recuerdo');
      expect(await pendingOps()).toEqual([]);
      expect(logs).toContainEqual({code:'memory_proposal_rejected',rejection:'cita'});
    });
    it('a correction of an answer (no draft) proposes in that same turn and saves only with «sí»',async()=>{
      const llm=scripted();const e=engine(llm);
      const reply=await say(e,'no, la facu es mi calendario Facultad');
      expect(reply).toContain('Perdón, entendí mal.');
      expect(reply).toContain('¿Lo recuerdo para la próxima? “la facu” = calendario Facultad');
      expect(await rows()).toEqual([]);
      expect(await say(e,'sí')).toContain('Listo, lo guardé');
      expect(await values()).toEqual(['alias|la facu|calendar|Facultad']);
      expect(llm.calls).toBe(1);
    });
    it('does not ask about something already remembered',async()=>{
      await save('alias|la facu|calendar|Facultad');
      const e=engine(scripted());
      expect(await say(e,'no, la facu es mi calendario Facultad')).not.toContain('Lo recuerdo');
      expect(await pendingOps()).toEqual([]);
    });
  });

  describe('listing and forgetting',()=>{
    it('lists nicknames and routines grouped, in Spanish, with no keys or hashes',async()=>{
      await save('alias|la facu|calendar|Facultad');await save('routine|martes|19:00|Bian');
      await say(engine(scripted()),'Recordá que prefiero respuestas breves');
      const llm=scripted();
      const reply=await say(engine(llm),'¿Qué sabés de mí?');
      expect(reply).toContain('Apodos:\n“la facu” es el calendario Facultad.');
      expect(reply).toContain('Rutinas:\nLos martes a las 19:00: Bian.');
      expect(reply).toContain('Otros datos:\nPreferís respuestas cortas.');
      expect(reply).not.toMatch(/alias[.|]|routine[.|]|[a-f0-9]{10,}|\|/);
      expect(llm.calls).toBe(0);
    });
    it('shows pages of 6',async()=>{
      for(const [i,day] of ['lunes','martes','miércoles','jueves','viernes','sábado','domingo'].entries())await save(`routine|${day}|0${i+1}:00|Cosa ${i+1}`);
      await save('alias|la facu|calendar|Facultad');
      const e=engine(scripted());
      const first=await say(e,'¿Qué sabés de mí?');
      expect(first.split('\n').filter(l=>/^(“|Los )/.test(l))).toHaveLength(6);
      expect(first).toContain('qué sabés de mí página 2');
      const second=await say(e,'qué sabés de mí página 2');
      expect(second.split('\n').filter(l=>/^(“|Los )/.test(l))).toHaveLength(2);
      expect(second).not.toContain('página 3');
    });
    it('forgets only that nickname, leaves a tombstone, and an explicit request restores it',async()=>{
      await save('alias|la facu|calendar|Facultad');await save('routine|martes|19:00|Bian');
      const llm=scripted();const e=engine(llm);
      expect(await say(e,'Olvidate de la facu')).toBe('Listo, borré ese apodo: “la facu” es el calendario Facultad.');
      expect(await values()).toEqual(['routine|martes|19:00|Bian']);
      expect((await db.query<{n:number}>('SELECT count(*)::int AS n FROM nexo.memory_tombstones')).rows[0]!.n).toBeGreaterThanOrEqual(2);
      expect(llm.calls).toBe(0);
      // An old message cannot bring it back.
      const stale=await service().save(ctx,{id:'stale',text:'x',kind:'text',receivedAt:new Date(clock.getTime()-5000)},'alias|la facu|calendar|Facultad');
      expect(stale).toMatchObject({saved:false,reply:expect.stringContaining('fue eliminado')});
      expect(await say(e,'Acordate de que la facu es el calendario Facultad')).toContain('Listo, lo guardé');
      expect(await values()).toEqual(['alias|la facu|calendar|Facultad','routine|martes|19:00|Bian']);
    });
    it('forgets by title or weekday, asks which when several match, and does not touch what it was not asked',async()=>{
      await save('routine|martes|19:00|Bian');await save('routine|martes|20:00|Yoga');await save('alias|la facu|calendar|Facultad');
      const llm=scripted();const e=engine(llm);
      const ask=await say(e,'Olvidate de los martes');
      expect(ask).toContain('Tengo varias cosas que coinciden');
      expect(ask).toContain('Los martes a las 19:00: Bian.');expect(ask).toContain('Los martes a las 20:00: Yoga.');
      expect(await values()).toHaveLength(3);
      expect(await say(e,'Olvidá lo de Bian')).toContain('borré esa rutina');
      expect(await values()).toEqual(['alias|la facu|calendar|Facultad','routine|martes|20:00|Yoga']);
      expect(await say(e,'olvidate de los martes')).toContain('borré esa rutina');
      expect(await values()).toEqual(['alias|la facu|calendar|Facultad']);
      expect(await say(e,'olvidate de la luna')).toContain('No encontré eso');
      expect(llm.calls).toBe(0);
    });
    it('the same nickname for a calendar and a folder is forgotten together',async()=>{
      await save('alias|la facu|calendar|Facultad');await save('alias|la facu|folder|Facultad');
      expect(await values()).toHaveLength(2);
      expect(await say(engine(scripted()),'olvidate de la facu')).toContain('borré ese apodo');
      expect(await values()).toEqual([]);
    });
    it('«borrá lo de X» with nothing remembered under that name goes to the model (it may be an event)',async()=>{
      await save('routine|martes|19:00|Bian');
      const llm=scripted();
      expect(await say(engine(llm),'borrá lo de Prueba Nexo')).toBe('ok');
      expect(llm.calls).toBe(1);expect(await values()).toHaveLength(1);
    });
    it.each(['borrá Bian','borrá el martes','borrá lo de la reunión con Bian','eliminá lo de la facu','sacá lo de Bian','cancelá lo de la facu'])('«%s» never touches memory: one Gemini call, nothing deleted',async text=>{
      await save('routine|martes|19:00|Bian');await save('alias|la facu|calendar|Facultad');
      const llm=scripted();const e=engine(llm);
      expect(await say(e,text)).toBe('ok');
      expect(llm.calls).toBe(1);
      expect(await values()).toEqual(['alias|la facu|calendar|Facultad','routine|martes|19:00|Bian']);
      const listing=await say(e,'¿Qué sabés de mí?');
      expect(listing).toContain('“la facu” es el calendario Facultad.');expect(listing).toContain('Los martes a las 19:00: Bian.');
      expect(llm.calls).toBe(1);
    });
    it('«olvidate de Bian» still deletes the routine and leaves a tombstone',async()=>{
      await save('routine|martes|19:00|Bian');await save('alias|la facu|calendar|Facultad');
      const llm=scripted();
      expect(await say(engine(llm),'olvidate de Bian')).toContain('borré esa rutina');
      expect(await values()).toEqual(['alias|la facu|calendar|Facultad']);
      expect((await db.query<{n:number}>('SELECT count(*)::int AS n FROM nexo.memory_tombstones')).rows[0]!.n).toBeGreaterThanOrEqual(2);
      expect(llm.calls).toBe(0);
    });
    it('does not delete a nickname when the user asks to delete an event that mentions it',async()=>{
      await save('alias|la facu|calendar|Facultad');
      const llm=scripted();
      expect(await say(engine(llm),'borrá el examen de la facu')).toBe('ok');
      expect(llm.calls).toBe(1);expect(await values()).toHaveLength(1);
    });
  });

  describe('limits, isolation and what Gemini receives',()=>{
    it('allows 20 nicknames and 20 routines; an update does not count and the 21st is refused',async()=>{
      for(let i=1;i<=20;i++)expect((await save(`alias|apodo ${i}|calendar|Facultad`)).saved).toBe(true);
      const refused=await save('alias|apodo 21|calendar|Facultad');
      expect(refused).toMatchObject({saved:false,reply:expect.stringContaining('Ya tengo 20 apodos')});
      expect((await save('alias|apodo 3|calendar|Familia')).saved).toBe(true);
      const days=['lunes','martes','miércoles','jueves','viernes','sábado','domingo'];
      for(let i=0;i<20;i++)expect((await save(`routine|${days[i%7]}|${String(8+Math.floor(i/7)).padStart(2,'0')}:00|Rutina ${i}`)).saved).toBe(true);
      expect(await save('routine|lunes|22:00|Una más')).toMatchObject({saved:false,reply:expect.stringContaining('Ya tengo 20 rutinas')});
      expect(await rows()).toHaveLength(40);
    });
    it('isolates owners: B neither reads, resolves nor deletes the nicknames of A',async()=>{
      await save('alias|la facu|calendar|Facultad');
      expect(await service().resolveAlias(ctx,'agendá en la facu','calendar')).toEqual({alias:'la facu',name:'Facultad'});
      expect(await service().resolveAlias(ctxB,'agendá en la facu','calendar')).toBeUndefined();
      expect(await service().resolveAlias(ctx,'agendá en la facu','folder')).toBeUndefined();
      const e=engine(scripted());
      expect(await say(e,'olvidate de la facu',ctxB)).toContain('No encontré eso');
      expect(await say(e,'¿Qué sabés de mí?',ctxB)).not.toContain('facu');
      expect(await values(ownerA)).toEqual(['alias|la facu|calendar|Facultad']);
      expect(await values(ownerB)).toEqual([]);
    });
    it('sends every nickname and routine to Gemini on each message, and the model sees them only as data',async()=>{
      await save('alias|la facu|calendar|Facultad');await save('routine|martes|19:00|Bian');
      const llm=scripted();const e=engine(llm);
      expect(await say(e,'Agendá lo de Bian este martes')).toContain('Preparé una propuesta');
      const sent=llm.inputs.at(-1)!.memories;
      expect(sent.map(m=>m.value).sort()).toEqual(['alias|la facu|calendar|Facultad','routine|martes|19:00|Bian']);
      expect(execute).not.toHaveBeenCalled();
      expect(await say(e,'hola')).toBe('ok');
      expect(llm.inputs.at(-1)!.memories).toHaveLength(2);
    });
    const longRecords=async()=>{
      for(let i=0;i<20;i++)await save(`alias|${`apodo largo ${String(i).padStart(2,'0')} `.padEnd(40,'x')}|calendar|${'Facultad'}`);
      const days=['lunes','martes','miércoles','jueves','viernes','sábado','domingo'];
      for(let i=0;i<20;i++)await save(`routine|${days[i%7]}|${String(8+Math.floor(i/7)).padStart(2,'0')}:00|${`Rutina ${i} `.padEnd(80,'y')}`);
      for(let i=0;i<10;i++)expect(await service().handle(ctx,{id:`st-${seq++}`,text:`Recordá que prefiero que uses un tono amable y claro número ${i} ${'con mucho cariño '.repeat(8)}`,kind:'text',receivedAt:(clock=new Date(clock.getTime()+1000))})).toMatchObject({reply:expect.stringContaining('Listo')});
      expect(await rows()).toHaveLength(50);
    };
    it('with 20+20+10 long records Gemini gets at most 40 records and 3 KB, and the whole input stays under 24 KB',async()=>{
      await longRecords();
      const llm=scripted();
      expect(await say(engine(llm),'hola')).toBe('ok');
      const input=llm.inputs[0]!;
      expect(input.memories.length).toBeLessThanOrEqual(MAX_MODEL_MEMORIES);
      expect(input.memories.length).toBeGreaterThan(10);
      expect(Buffer.byteLength(JSON.stringify(input.memories))).toBeLessThanOrEqual(3072);
      expect(Buffer.byteLength(JSON.stringify(input))).toBeLessThanOrEqual(24000);
    });
    it('the real adapter accepts that input (no llm_input_too_large) and still caps the records at 40',async()=>{
      await longRecords();
      const bodies:string[]=[];
      const fetcher=vi.fn(async(_url:unknown,init?:RequestInit)=>{
        bodies.push(String(init?.body));
        return new Response(JSON.stringify({candidates:[{finishReason:'STOP',content:{parts:[{text:'{"kind":"reply","text":"Hola desde el simulador"}'}]}}]}));
      });
      const gemini=new GeminiInterpreter({apiKey:'test-key',model:'gemini-test',fetch:fetcher as unknown as typeof fetch});
      expect(await say(engine(gemini),'hola')).toBe('Hola desde el simulador');
      const sent=JSON.parse(bodies[0]!) as {systemInstruction:{parts:[{text:string}]};contents:[{parts:[{text:string}]}]};
      expect(Buffer.byteLength(sent.contents[0].parts[0].text)).toBeLessThanOrEqual(24000);
      expect(sent.systemInstruction.parts[0].text).toContain('Una rutina nunca crea un evento ni un aviso por sí sola');
      const base:LlmInput={text:'hola',now:'2026-11-24T12:00:00-03:00',timezone:zone,history:[],memories:[]};
      const entry=(i:number)=>({category:'preference' as const,key:`alias.${i}`,value:'alias|a|calendar|Facultad'});
      await expect(gemini.interpret({...base,memories:Array.from({length:MAX_MODEL_MEMORIES},(_,i)=>entry(i))})).resolves.toMatchObject({kind:'reply'});
      await expect(gemini.interpret({...base,memories:Array.from({length:MAX_MODEL_MEMORIES+1},(_,i)=>entry(i))})).rejects.toThrow('llm_input_too_large');
    });
    it('trims the oldest history first when text and history push the input past 24 KB, and keeps the memories',async()=>{
      await save('alias|la facu|calendar|Facultad');await save('routine|martes|19:00|Bian');
      const llm=scripted(()=>({kind:'reply',text:'ñ'.repeat(1500)}));const e=engine(llm);
      for(let i=0;i<6;i++)await say(e,`${'ñ'.repeat(950)} ${i}`);
      const reply=await say(e,'ñ'.repeat(3900));
      expect(reply).toBe('ñ'.repeat(1500));
      const input=llm.inputs.at(-1)!;
      expect(Buffer.byteLength(JSON.stringify(input))).toBeLessThanOrEqual(24000);
      expect(input.history.length).toBeLessThan(12);
      expect(input.memories).toHaveLength(2);
    });
  });
});
