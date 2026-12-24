import { PGlite } from '@electric-sql/pglite';
import { afterAll,beforeAll,beforeEach,describe,expect,it,vi } from 'vitest';
import { adapter,migrate,ownerA,ownerB,seed } from './helpers/database.js';
import { ScriptedInterpreter } from './helpers/scripted-llm.js';
import { corpus,MON,SUN_LATE,TUE,type CorpusEntry } from './fixtures/agenda-corpus.js';
import { asUser } from '../src/providers/database.js';
import { ConversationEngine,llmRateLimitedReply } from '../src/assistant/conversation.js';
import { AGENDA_MAX_DAYS,capRange,checkWrittenDates,confirmationQuestion,kindEvidence,legacyExamKinds,parseProposal,periodToRange,proposalMarker,proposalRange,rangeDays,rangeFirstLast,validDayStart,writtenDates } from '../src/assistant/agenda.js';
import { GeminiInterpreter,agendaSchema,interpretationSchema } from '../src/assistant/gemini.js';
import { z } from 'zod';
import type { ActionPort,AgendaKind,AgendaPeriod,AssistantContext,CalendarQuery,CalendarReadResult,Interpretation,LlmInput } from '../src/assistant/contracts.js';
import type { NoteSearch,NotesService } from '../src/notes/service.js';
import type { GmailService } from '../src/gmail/service.js';
import type { RemindersService } from '../src/reminders/service.js';
import { safeLogRecord } from '../src/logging.js';
import type { Queryable } from '../src/providers/database.js';

const zone='America/Argentina/Cordoba';
const interval='¿Qué intervalo de fechas querés revisar en Calendar y notas? Decime desde qué día hasta cuál.';
const agendaOf=(periodo:AgendaPeriod,tipos:Array<[AgendaKind,string]>=[],destino:'calendar'|'notas'|'ambos'='calendar',certeza:'alta'|'baja'='alta'):Interpretation=>
  ({kind:'agenda',periodo,tipos:tipos.map(([tipo,cita])=>({tipo,cita})),destino,certeza});

describe('agenda interpretation end to end (scripted Gemini, PGlite)',()=>{
  let db:PGlite,ctx:AssistantContext,ctxB:AssistantContext,seq=0,clock=new Date(TUE);
  const logs:Record<string,unknown>[]=[];
  const calendar=vi.fn<(client:Queryable,ctx:AssistantContext,query:CalendarQuery)=>Promise<CalendarReadResult>>(async()=>({status:'ok',text:'- Evento sintético',stored:'ref'}));
  const findDates=vi.fn<(client:Queryable,ctx:AssistantContext,q:string)=>Promise<NoteSearch>>(async()=>({results:[{path:'Facultad/Fechas',snippet:'',excerpt:'',datedLines:['Parcial: 25/11/2026'],omittedLines:0}],partial:false}));
  const gmailQuery=vi.fn(async()=>({text:'Correos sintéticos',stored:'Correos sintéticos'}));
  const execute=vi.fn(async()=>({text:'Acción confirmada.'}));
  const notesAnswer=vi.fn(async()=>'respuesta');
  const engine=(llm:ScriptedInterpreter,at:string=TUE,provider:ActionPort={queryResult:calendar,execute})=>{
    clock=new Date(at);
    return new ConversationEngine(adapter(db),llm,provider,{
      notes:{findDates} as unknown as NotesService,gmail:{query:gmailQuery} as unknown as GmailService,notesAnswer:{answer:notesAnswer},
      reminders:{context:async()=>[],prepare:async(_c:unknown,_x:unknown,d:unknown)=>d} as unknown as RemindersService,
      now:()=>clock,llmBudgetTokens:100,log:entry=>logs.push(safeLogRecord(entry))});
  };
  const say=(e:ConversationEngine,text:string,who:AssistantContext=ctx,id=`ai-${seq++}`)=>e.respond(who,{text,id,kind:'text',receivedAt:clock});
  const stored=async(id:string)=>(await asUser(adapter(db),ownerA,c=>c.query('SELECT reply_text FROM nexo.assistant_turns WHERE message_id=$1',[id]))).rows[0]?.reply_text as string|undefined;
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
  beforeEach(async()=>{await db.exec("UPDATE nexo.assistant_operations SET status='cancelled' WHERE status='pending'");calendar.mockClear();findDates.mockClear();gmailQuery.mockClear();execute.mockClear();notesAnswer.mockClear();logs.length=0;});
  afterAll(async()=>{await db.close();});

  it('the corpus has unique phrases and every entry names where it came from',()=>{
    expect(new Set(corpus.map(e=>e.text)).size).toBe(corpus.length);
    expect(new Set(corpus.map(e=>e.id)).size).toBe(corpus.length);
    for(const e of corpus)expect(e.replaces,e.id).toBeTruthy();
  });
  describe.each(corpus.map(e=>[e.id,e.text,e] as [string,string,CorpusEntry]))('%s · %s',(_id,_text,e)=>{
    it('one Gemini call, the expected route, range, kinds and sources',async()=>{
      const llm=new ScriptedInterpreter(corpus);
      const id=`ai-${seq++}`;
      const reply=await say(engine(llm,e.now??TUE),e.text,ctx,id);
      expect(llm.calls).toBe(1);
      const x=e.expect;
      if(x.route==='agenda') {
        expect(calendar,reply).toHaveBeenCalledOnce();
        const query=calendar.mock.calls[0]![2];
        expect(query.type).toBe('calendar.list');
        expect(query.fields).toMatchObject({start:x.start,end:x.end,timezone:zone});
        expect(query.fields._titleWords??'').toBe((x.kinds??[]).join(','));
        expect(findDates).toHaveBeenCalledTimes(x.notes?1:0);
        if(x.notes&&x.notesQuery!==undefined)expect(findDates.mock.calls[0]![2]).toBe(x.notesQuery);
        expect(reply).toContain(`Calendar · ${x.label}`);
        expect(reply.includes('Notas ·')).toBe(x.notes);
        for(const text of x.contains??[])expect(reply).toContain(text);
        expect(reply).not.toMatch(/\d{4}-\d{2}-\d{2}|T\d{2}:\d{2}|America\//);
        expect(await stored(id)).toMatch(/^\[Agenda consultada: Calendar=ok; notas=(?:ok|skipped); referencias=\d\]$/);
      } else if(x.route==='ask') {
        expect(reply).toBe(x.question);
        expect(calendar).not.toHaveBeenCalled();expect(findDates).not.toHaveBeenCalled();
        // The proposal lives in the turn marker: days and kinds only, no IDs and no text of the user.
        expect(parseProposal(await stored(id))).toBeDefined();
      } else {
        expect(calendar).not.toHaveBeenCalled();expect(findDates).not.toHaveBeenCalled();
        if(x.route==='interval')expect(reply).toBe(interval);
        if(x.route==='reply')expect(reply).toBe(x.text);
        if(x.route==='draft'){expect(reply).toContain('Preparé una propuesta');expect(reply).toContain(x.preview);}
        if(x.route==='gmail'){expect(gmailQuery).toHaveBeenCalledOnce();expect(reply).toBe('Correos sintéticos');}
      }
      if(x.route!=='gmail')expect(gmailQuery).not.toHaveBeenCalled();
    });
  });

  describe('«sí» to a proposed agenda costs zero Gemini calls',()=>{
    it('«qué tengo hacia el final del mes» asks, «sí» runs the stored range with 0 calls, a second «sí» has nothing to confirm',async()=>{
      const llm=new ScriptedInterpreter(corpus);const e=engine(llm,TUE);
      expect(await say(e,'qué tengo hacia el final del mes')).toBe('Entendí que querés ver la agenda hasta fin de mes (del 24/11 al 30/11), ¿es así?');
      expect(llm.calls).toBe(1);expect(calendar).not.toHaveBeenCalled();
      const reply=await say(e,'sí');
      expect(llm.calls).toBe(1);
      expect(reply).toContain('Calendar · del 24/11 al 30/11');
      expect(calendar).toHaveBeenCalledOnce();
      expect(calendar.mock.calls[0]![2].fields).toMatchObject({start:'2026-11-24T03:00:00.000Z',end:'2026-12-01T03:00:00.000Z',timezone:zone});
      expect(await say(e,'sí')).toBe('No tengo nada pendiente para confirmar.');
      expect(llm.calls).toBe(1);expect(calendar).toHaveBeenCalledOnce();
    });
    it('the kinds and the notes decision survive the question; notes keywords come from the original phrase',async()=>{
      const llm=new ScriptedInterpreter(corpus);const e=engine(llm,MON);
      await say(e,'qué finales tengo de diciembre a noviembre');
      expect(calendar).not.toHaveBeenCalled();
      const reply=await say(e,'dale');
      expect(llm.calls).toBe(1);
      expect(calendar.mock.calls[0]![2].fields).toMatchObject({start:'2026-11-01T03:00:00.000Z',end:'2027-01-01T03:00:00.000Z',_titleWords:'final'});
      expect(findDates).toHaveBeenCalledOnce();expect(reply).toContain('Calendar · del 1/11 al 31/12');expect(reply).toContain('Notas ·');
    });
      it('a saved calendar.day_start moves the Calendar query; the «sí» of an offer uses it too; without it, midnight',async()=>{
      const memory={handle:async()=>undefined,retrieve:async()=>[{category:'preference',key:'calendar.day_start',value:'06:00'}]};
      const withStart=()=>new ConversationEngine(adapter(db),new ScriptedInterpreter(corpus,()=>agendaOf({tipo:'proximos_dias',n:2})),{queryResult:calendar,execute},
        {memory:memory as never,now:()=>new Date(TUE),llmBudgetTokens:100,log:entry=>logs.push(safeLogRecord(entry))});
      clock=new Date(TUE);
      const reply=await withStart().respond(ctx,{text:'mi agenda de los próximos dos días',id:`ai-${seq++}`,kind:'text',receivedAt:clock});
      expect(calendar.mock.calls[0]![2].fields).toMatchObject({start:'2026-11-24T09:00:00.000Z',end:'2026-11-26T09:00:00.000Z'});
      expect(reply).toContain('del 24/11 al 25/11');
      calendar.mockClear();
      const plain=engine(new ScriptedInterpreter(corpus,()=>agendaOf({tipo:'proximos_dias',n:2})));
      await say(plain,'mi agenda de los próximos dos días');
      expect(calendar.mock.calls[0]![2].fields).toMatchObject({start:'2026-11-24T03:00:00.000Z',end:'2026-11-26T03:00:00.000Z'});
    });
  it('the offer of the maximum: «sí» lists exactly 92 days from the first day',async()=>{
      const llm=new ScriptedInterpreter(corpus);const e=engine(llm,MON);
      await say(e,'agenda de noviembre a abril');
      const reply=await say(e,'sí');
      expect(llm.calls).toBe(1);
      expect(calendar.mock.calls[0]![2].fields).toMatchObject({start:'2026-11-01T03:00:00.000Z',end:'2027-02-01T03:00:00.000Z'});
      expect(reply).toContain('Calendar · del 1/11 al 31/1');
    });
    it('a default 30-day proposal keeps its «sin rango indicado» note after the «sí»',async()=>{
      const llm=new ScriptedInterpreter(corpus);const e=engine(llm,MON);
      await say(e,'¿Y mis compromisos?');
      expect(await say(e,'sí')).toContain('sin rango indicado: próximos 30 días');
      expect(llm.calls).toBe(1);
    });
    it('«no, la otra» is not a «sí»: it goes to Gemini normally',async()=>{
      const llm=new ScriptedInterpreter([...corpus,{text:'no, la otra',gemini:agendaOf({tipo:'semana_que_viene'})}]);const e=engine(llm,TUE);
      await say(e,'qué tengo hacia el final del mes');
      const reply=await say(e,'no, la otra');
      expect(llm.calls).toBe(2);expect(reply).toContain('Calendar · del 30/11 al 6/12');
    });
    it('only the immediately previous turn counts: after another message a «sí» runs nothing',async()=>{
      const llm=new ScriptedInterpreter(corpus);const e=engine(llm,TUE);
      await say(e,'qué tengo hacia el final del mes');await say(e,'y eso?');
      expect(await say(e,'sí')).toBe('No tengo nada pendiente para confirmar.');
      expect(calendar).not.toHaveBeenCalled();expect(llm.calls).toBe(2);
    });
    it('another owner\'s «sí» and an expired proposal run nothing',async()=>{
      const llm=new ScriptedInterpreter(corpus);const e=engine(llm,TUE);
      await say(e,'qué tengo hacia el final del mes');
      expect(await say(e,'sí',ctxB)).toBe('No tengo nada pendiente para confirmar.');
      clock=new Date(Date.parse(TUE)+25*3600000);
      expect(await say(e,'sí')).toBe('No tengo nada pendiente para confirmar.');
      expect(calendar).not.toHaveBeenCalled();
    });
    it('with a draft pending, a «sí» right after the agenda question answers the question and leaves the draft untouched',async()=>{
      const llm=new ScriptedInterpreter(corpus);const e=engine(llm,TUE);
      expect(await say(e,'agendá el parcial el 3/12')).toContain('Preparé una propuesta');
      await say(e,'qué tengo hacia el final del mes');
      expect(await say(e,'sí')).toContain('Calendar · del 24/11 al 30/11');
      expect(execute).not.toHaveBeenCalled();
      expect(await say(e,'sí')).toBe('Acción confirmada.');expect(execute).toHaveBeenCalledOnce();
    });
    it('the stored marker carries days, kinds and flags only',async()=>{
      const id='ai-marker';
      await say(engine(new ScriptedInterpreter(corpus),MON),'qué finales tengo de diciembre a noviembre',ctx,id);
      expect(await stored(id)).toBe('[agenda propuesta: del=2026-11-01; al=2026-12-31; tipos=final; destino=calendar; notas=1; def=0]');
    });
  });

  it('a duplicate delivery of an agenda question neither calls Gemini nor Calendar twice',async()=>{
    const llm=new ScriptedInterpreter(corpus);const e=engine(llm,MON);
    await say(e,'¿qué tengo?',ctx,'ai-dup');
    const again=await say(e,'¿qué tengo?',ctx,'ai-dup');
    expect(again).toContain('[Agenda consultada:');expect(llm.calls).toBe(1);expect(calendar).toHaveBeenCalledOnce();
  });
  it('a follow-up does not inherit the previous kinds',async()=>{
    const llm=new ScriptedInterpreter(corpus);const e=engine(llm,MON);
    await say(e,'¿qué finales tengo?');calendar.mockClear();findDates.mockClear();
    const reply=await say(e,'¿y esta semana cuáles tengo?');
    expect(calendar.mock.calls[0]![2].fields._titleWords).toBeUndefined();
    expect(findDates).not.toHaveBeenCalled();expect(reply).not.toContain('Notas ·');
  });
  it('429 answers the limit message and never guesses an agenda with keywords',async()=>{
    const llm=new ScriptedInterpreter([],()=>{throw new Error('llm_rate_limited');});
    expect(await say(engine(llm),'qué tengo esta semana')).toBe(llmRateLimitedReply);
    expect(calendar).not.toHaveBeenCalled();expect(findDates).not.toHaveBeenCalled();expect(llm.calls).toBe(1);
  });
  it('HTML entities in the quote are decoded before the evidence check',async()=>{
    const llm=new ScriptedInterpreter([{text:'exámenes de diciembre',gemini:agendaOf({tipo:'meses',meses:[12]},[['examen','exam&eacute;nes']])}]);
    await say(engine(llm,MON),'exámenes de diciembre');
    expect(calendar.mock.calls[0]![2].fields._titleWords).toBe('examen');expect(findDates).toHaveBeenCalledOnce();
  });
  it('a phrase missing from the corpus fails loudly',async()=>{
    await expect(new ScriptedInterpreter(corpus).interpret({text:'frase que no está',now:'',timezone:zone,history:[],memories:[]})).rejects.toThrow('scripted_llm_phrase_not_in_corpus');
  });

  describe('previous Gemini shapes are converted and logged (agenda_legacy_shape), without text',()=>{
    const legacy=(output:Interpretation,text:string,at=TUE)=>say(engine(new ScriptedInterpreter([],()=>output),at),text);
    it('LEG-1 agenda.search with loose bounds',async()=>{
      const reply=await legacy({kind:'query',query:{type:'agenda.search',fields:{start:'2026-11-25T03:00:00Z',end:'2026-11-26T03:00:00Z'}}},'¿Y mis compromisos privados?');
      expect(calendar.mock.calls[0]![2].fields).toMatchObject({start:'2026-11-25T03:00:00.000Z',end:'2026-11-26T03:00:00.000Z'});
      expect(reply).toContain('Calendar · el 25/11');
      expect(logs.filter(l=>l.code==='agenda_legacy_shape')).toEqual([{code:'agenda_legacy_shape',shape:'agenda.search',count:1}]);
      expect(JSON.stringify(logs)).not.toContain('compromisos');
    });
    it('LEG-2 calendar.list with bounds becomes a date range (never the model instants)',async()=>{
      await legacy({kind:'query',query:{type:'calendar.list',fields:{start:'2026-11-24T10:00:00Z',end:'2026-12-01T10:00:00Z'}}},'mostrame el calendario');
      expect(calendar.mock.calls[0]![2].fields).toMatchObject({start:'2026-11-24T03:00:00.000Z',end:'2026-12-02T03:00:00.000Z'});
      expect(logs).toContainEqual({code:'agenda_legacy_shape',shape:'calendar.list',count:1});
    });
    it('LEG-3 notes.search whose q names an exam kind the user wrote becomes an agenda read with notes',async()=>{
      const reply=await legacy({kind:'query',query:{type:'notes.search',fields:{q:'fecha parcial de analisis 3'}}},'¿cuándo es el parcial de análisis 3?');
      expect(calendar).toHaveBeenCalledOnce();expect(calendar.mock.calls[0]![2].fields._titleWords).toBe('parcial');
      expect(findDates.mock.calls[0]![2]).toBe('analisis 3');expect(reply).toContain('sin rango indicado');
      expect(logs).toContainEqual({code:'agenda_legacy_shape',shape:'notes.search',count:1});
    });
    it('LEG-4 notes.search without the kind in the user\'s own text, and calendar.list without bounds, keep their old paths',async()=>{
      const notes={find:async()=>({results:[],partial:false}),findDates,query:async()=>'Notas sintéticas'} as unknown as NotesService;
      const single=vi.fn(async()=>({text:'Lista sintética.',stored:'Lista sintética.'}));
      const make=(output:Interpretation)=>new ConversationEngine(adapter(db),new ScriptedInterpreter([],()=>output),{query:single,queryResult:calendar,execute},{notes,now:()=>new Date(TUE),llmBudgetTokens:100,log:entry=>logs.push(safeLogRecord(entry))});
      expect(await say(make({kind:'query',query:{type:'notes.search',fields:{q:'fecha parcial analisis 3'}}}),'mostrame mis apuntes')).toBe('Notas sintéticas');
      expect(await say(make({kind:'query',query:{type:'calendar.list',fields:{}}}),'mostrame los eventos de hoy')).toBe('Lista sintética.');
      expect(calendar).not.toHaveBeenCalled();expect(logs.some(l=>l.code==='agenda_legacy_shape')).toBe(false);
    });
    it('the legacy exam kinds still need evidence in the text',()=>{
      expect(legacyExamKinds('decime los finales y parciales')).toEqual(['final','parcial']);
      expect(legacyExamKinds('qué tengo al final del mes')).toEqual([]);
      expect(legacyExamKinds('qué es un examen')).toEqual(['examen']);
    });
  });
});

describe('periodToRange',()=>{
  const at=(iso:string)=>new Date(iso);
  const tue=at(TUE);
  const r=(tipo:AgendaPeriod['tipo'],extra:Partial<AgendaPeriod>={},now=tue,z=zone)=>periodToRange({tipo,...extra},now,z);
  it('on Tuesday 24/11/2026 in Córdoba: week, next week, next 7 days, months, to the end of the month',()=>{
    expect(r('esta_semana')).toMatchObject({start:'2026-11-24T03:00:00.000Z',end:'2026-11-30T03:00:00.000Z',label:'del 24/11 al 29/11',defaulted:false});
    expect(r('semana_que_viene')).toMatchObject({start:'2026-11-30T03:00:00.000Z',end:'2026-12-07T03:00:00.000Z',label:'del 30/11 al 6/12'});
    expect(r('proximos_dias',{n:7})).toMatchObject({start:'2026-11-24T03:00:00.000Z',end:'2026-12-01T03:00:00.000Z',label:'del 24/11 al 30/11'});
    expect(r('meses',{meses:[11,12]})).toMatchObject({start:'2026-11-01T03:00:00.000Z',end:'2027-01-01T03:00:00.000Z',label:'del 1/11 al 31/12'});
    expect(r('hasta_fin_de_mes')).toMatchObject({start:'2026-11-24T03:00:00.000Z',end:'2026-12-01T03:00:00.000Z',label:'del 24/11 al 30/11'});
    expect(r('hoy')).toMatchObject({start:'2026-11-24T03:00:00.000Z',end:'2026-11-25T03:00:00.000Z',label:'el 24/11'});
    expect(r('mañana')).toMatchObject({label:'el 25/11'});expect(r('pasado_mañana')).toMatchObject({label:'el 26/11'});
    expect(r('este_mes')).toMatchObject({start:'2026-11-01T03:00:00.000Z',end:'2026-12-01T03:00:00.000Z'});
    expect(r('mes_que_viene')).toMatchObject({start:'2026-12-01T03:00:00.000Z',end:'2027-01-01T03:00:00.000Z'});
    expect(r('fechas',{desde:'2026-11-20',hasta:'2026-12-05'})).toMatchObject({start:'2026-11-20T03:00:00.000Z',end:'2026-12-06T03:00:00.000Z',label:'del 20/11 al 5/12'});
    expect(r('fechas',{desde:'2026-12-10'})).toMatchObject({label:'el 10/12'});
    expect(r('sin_periodo')).toMatchObject({start:'2026-11-24T03:00:00.000Z',end:'2026-12-24T03:00:00.000Z',defaulted:true});
  });
  it('the week runs Monday to Sunday: Sunday and Monday edges',()=>{
    const sunday=at('2026-11-29T15:00:00Z'),monday=at('2026-11-30T15:00:00Z');
    expect(r('esta_semana',{},sunday)).toMatchObject({label:'el 29/11'});
    expect(r('esta_semana',{},monday)).toMatchObject({label:'del 30/11 al 6/12'});
    expect(r('semana_que_viene',{},sunday)).toMatchObject({label:'del 30/11 al 6/12'});
    expect(r('semana_que_viene',{},monday)).toMatchObject({label:'del 7/12 al 13/12'});
    expect(r('hasta_fin_de_mes',{},monday)).toMatchObject({label:'el 30/11'});
  });
  it('the local day decides, not UTC: Sunday 23:53 in Córdoba is still Sunday',()=>{
    expect(r('hoy',{},at(SUN_LATE))).toMatchObject({start:'2026-11-22T03:00:00.000Z',label:'el 22/11'});
    expect(r('esta_semana',{},at(SUN_LATE))).toMatchObject({label:'el 22/11'});
  });
  it('year end: weeks, next month and months that cross into the next year',()=>{
    const monday=at('2026-12-28T15:00:00Z'),dec31=at('2026-12-31T15:00:00Z');
    expect(r('esta_semana',{},monday)).toMatchObject({start:'2026-12-28T03:00:00.000Z',end:'2027-01-04T03:00:00.000Z',label:'del 28/12 al 3/1'});
    expect(r('semana_que_viene',{},monday)).toMatchObject({label:'del 4/1 al 10/1'});
    expect(r('mes_que_viene',{},dec31)).toMatchObject({start:'2027-01-01T03:00:00.000Z',end:'2027-02-01T03:00:00.000Z'});
    expect(r('meses',{meses:[12,1]},dec31)).toMatchObject({start:'2026-12-01T03:00:00.000Z',end:'2027-02-01T03:00:00.000Z',label:'del 1/12 al 31/1'});
    expect(r('meses',{meses:[1]},dec31)).toMatchObject({start:'2027-01-01T03:00:00.000Z'});
    expect(r('hasta_fin_de_mes',{},dec31)).toMatchObject({label:'el 31/12'});
  });
  it('Madrid: a 23-hour day and a 25-hour day are covered exactly',()=>{
    const short=r('hoy',{},at('2026-03-29T10:00:00Z'),'Europe/Madrid')!,long=r('hoy',{},at('2026-10-25T10:00:00Z'),'Europe/Madrid')!;
    expect(short).toMatchObject({start:'2026-03-28T23:00:00.000Z',end:'2026-03-29T22:00:00.000Z'});
    expect((Date.parse(short.end)-Date.parse(short.start))/3600000).toBe(23);
    expect(long).toMatchObject({start:'2026-10-24T22:00:00.000Z',end:'2026-10-25T23:00:00.000Z'});
    expect((Date.parse(long.end)-Date.parse(long.start))/3600000).toBe(25);
    // A week that contains the 25-hour day still ends at local midnight.
    expect(r('esta_semana',{},at('2026-10-23T10:00:00Z'),'Europe/Madrid')).toMatchObject({start:'2026-10-22T22:00:00.000Z',end:'2026-10-25T23:00:00.000Z',label:'del 23/10 al 25/10'});
    expect(rangeDays(long)).toBe(1);
  });
  it('a period missing what its type needs has no range (the engine asks)',()=>{
    for(const bad of [{tipo:'proximos_dias'},{tipo:'proximos_dias',n:0},{tipo:'proximos_dias',n:93},{tipo:'proximos_dias',n:2.5},{tipo:'meses'},{tipo:'meses',meses:[]},{tipo:'meses',meses:[13]},
      {tipo:'fechas'},{tipo:'fechas',desde:'2026-02-31'},{tipo:'fechas',desde:'2026-12-05',hasta:'2026-11-20'},{tipo:'fechas',desde:'2026-11-20T03:00:00Z'},{tipo:'otro'}] as AgendaPeriod[])
      expect(periodToRange(bad,tue,zone),JSON.stringify(bad)).toBeUndefined();
  });
  it('the 92-day cap: counted in local days, the offer is the first 92 days',()=>{
    const months=r('meses',{meses:[11,12]})!;
    expect(rangeDays(months)).toBe(61);
    const long=r('meses',{meses:[11,12,1,2,3,4]})!;
    expect(rangeDays(long)).toBeGreaterThan(AGENDA_MAX_DAYS);
    const capped=capRange(long);
    expect(rangeDays(capped)).toBe(AGENDA_MAX_DAYS);expect(capped).toMatchObject({start:long.start,end:'2027-02-01T03:00:00.000Z',label:'del 1/11 al 31/1'});
  });
  it('«próximos N días» are N days counting today; 92 days fit the cap and 1 is today',()=>{
    for(const n of [1,2,7,30,92]) {
      const range=r('proximos_dias',{n})!;
      expect(rangeDays(range),`n=${n}`).toBe(n);
    }
    expect(r('proximos_dias',{n:1})).toMatchObject({start:r('hoy')!.start,end:r('hoy')!.end,label:'el 24/11'});
    const max=r('proximos_dias',{n:92})!;
    expect(rangeDays(max)).toBe(AGENDA_MAX_DAYS);expect(capRange(max)).toMatchObject({start:max.start,end:max.end});
    expect(r('proximos_dias',{n:92})).toMatchObject({end:'2027-02-24T03:00:00.000Z',label:'del 24/11 al 23/2'});
    expect(confirmationQuestion({tipo:'proximos_dias',n:92},max)).toContain('de los próximos 92 días (del 24/11 al 23/2)');
  });
  it('calendar.day_start: a range runs from that hour to the same hour of the day after the last one',()=>{
    const d=(tipo:AgendaPeriod['tipo'],extra:Partial<AgendaPeriod>={})=>periodToRange({tipo,...extra},tue,zone,'06:00')!;
    expect(d('hoy')).toMatchObject({start:'2026-11-24T09:00:00.000Z',end:'2026-11-25T09:00:00.000Z',label:'el 24/11',dayStart:'06:00'});
    expect(d('esta_semana')).toMatchObject({start:'2026-11-24T09:00:00.000Z',end:'2026-11-30T09:00:00.000Z',label:'del 24/11 al 29/11'});
    expect(d('proximos_dias',{n:7})).toMatchObject({end:'2026-12-01T09:00:00.000Z',label:'del 24/11 al 30/11'});
    expect(rangeDays(d('proximos_dias',{n:92}))).toBe(92);
    expect(rangeFirstLast(d('meses',{meses:[11,12]}))).toEqual({first:'2026-11-01',last:'2026-12-31'});
    expect(d('fechas',{desde:'2026-12-01',hasta:'2026-12-02'})).toMatchObject({start:'2026-12-01T09:00:00.000Z',end:'2026-12-03T09:00:00.000Z'});
    const long=d('meses',{meses:[11,12,1,2,3,4]});
    expect(capRange(long)).toMatchObject({start:long.start,end:'2027-02-01T09:00:00.000Z',dayStart:'06:00'});
    expect(rangeDays(capRange(long))).toBe(AGENDA_MAX_DAYS);
    expect(proposalRange({first:'2026-11-24',last:'2026-11-24',kinds:[],destino:'calendar',notes:false,defaulted:false},zone,'06:00')).toMatchObject({start:'2026-11-24T09:00:00.000Z',end:'2026-11-25T09:00:00.000Z'});
    expect(validDayStart('07:30')).toBe('07:30');
    for(const bad of ['24:00','7:00','06:60','',undefined,'no'])expect(validDayStart(bad)).toBe('00:00');
  });
  it('the question is built from the converted period, not from model text',()=>{
    expect(confirmationQuestion({tipo:'semana_que_viene'},r('semana_que_viene')!)).toBe('Entendí que querés ver la agenda de la semana que viene (del 30/11 al 6/12), ¿es así?');
    expect(confirmationQuestion({tipo:'proximos_dias',n:3},r('proximos_dias',{n:3})!)).toBe('Entendí que querés ver la agenda de los próximos 3 días (del 24/11 al 26/11), ¿es así?');
    expect(confirmationQuestion({tipo:'meses',meses:[10,11,12]},r('meses',{meses:[11,12]})!)).toContain('de octubre, noviembre y diciembre');
  });
});

describe('kindEvidence (the old agendaKinds rule, now a validator of what Gemini quoted)',()=>{
  const k=(text:string,...tipos:Array<[AgendaKind,string]>)=>kindEvidence(text,tipos.map(([tipo,cita])=>({tipo,cita})));
  it('plurals always, «examen» in either number, singular only before a subject',()=>{
    expect(k('decime los finales que tenemos en noviembre y diciembre',['final','finales'])).toEqual(['final']);
    expect(k('cuándo es el final de Análisis 3',['final','final'])).toEqual(['final']);
    expect(k('cuándo es el final de Análisis 3',['final','el final de Análisis'])).toEqual(['final']);
    expect(k('qué tengo al final del mes',['final','final'])).toEqual([]);
    expect(k('hasta el final de diciembre',['final','final'])).toEqual([]);
    expect(k('parciales y exámenes de diciembre',['parcial','parciales'],['examen','exámenes'])).toEqual(['parcial','examen']);
    expect(k('parciales y exámenes de diciembre',['examen','exámenes'],['parcial','parciales'])).toEqual(['parcial','examen']);
    expect(k('qué es un examen',['examen','examen'])).toEqual(['examen']);
    for(const phrase of ['qué tengo para el final de la semana','agenda hasta el final de este mes','decime todo hasta el final de todo','cuándo es el final de cada cuatrimestre'])expect(k(phrase,['final','final']),phrase).toEqual([]);
    expect(k('qué hay en el parcial de la materia',['parcial','parcial'])).toEqual([]);
    expect(k('cuándo es el parcial de Química',['parcial','parcial'])).toEqual(['parcial']);
  });
  it('entregas and cursadas follow the same rule',()=>{
    expect(k('qué entregas tengo',['entrega','entregas'])).toEqual(['entrega']);
    expect(k('cuál es la entrega de Física',['entrega','entrega'])).toEqual(['entrega']);
    expect(k('cuál es la fecha de entrega',['entrega','entrega'])).toEqual([]);
    expect(k('qué cursadas tengo',['cursada','cursadas'])).toEqual(['cursada']);
  });
  it('a quote that is not in the text, that is not a whole word, or that does not carry the kind is discarded; no inheritance',()=>{
    expect(k('qué tengo esta semana',['final','finales'])).toEqual([]);
    expect(k('tengo que finalizar el informe',['final','final'])).toEqual([]);
    expect(k('los finales de Análisis',['final','Análisis'])).toEqual([]);
    expect(k('los finales',['parcial','finales'])).toEqual([]);
    expect(k('los FINALES',['final','Finales'])).toEqual(['final']);
    expect(k('los finales',['final',''],['final','  '])).toEqual([]);
    expect(k('los finales',['final','finales'],['final','finales'])).toEqual(['final']);
    expect(kindEvidence('y esta semana',[])).toEqual([]);
  });
});

describe('written dates cross-check',()=>{
  const now=new Date(TUE);
  it('reads the formats people write and ignores hours',()=>{
    expect(writtenDates('del 20/11 al 5/12',2026).dates).toEqual([{y:undefined,m:11,d:20},{y:undefined,m:12,d:5}]);
    expect(writtenDates('el 10 de diciembre de 2026',2026).dates).toEqual([{y:2026,m:12,d:10}]);
    expect(writtenDates('2026-12-10',2026).dates).toEqual([{y:2026,m:12,d:10}]);
    expect(writtenDates('de 10-12 hs y a las 9/10 hs',2026).dates).toEqual([]);
    expect(writtenDates('29 de febrero',2027).impossible).toBe(false);
    expect(writtenDates('29 de febrero',2025).impossible).toBe(true);
    for(const bad of ['31 de febrero','31/02','31 de noviembre','13/45','0/5'])expect(writtenDates(bad,2026).impossible,bad).toBe(true);
  });
  it('ok when desde/hasta are the written days; mismatch when they are not or the period is not dates; impossible always',()=>{
    expect(checkWrittenDates('qué tengo esta semana',{tipo:'esta_semana'},now,zone)).toBe('ok');
    expect(checkWrittenDates('del 20/11 al 5/12',{tipo:'fechas',desde:'2026-11-20',hasta:'2026-12-05'},now,zone)).toBe('ok');
    expect(checkWrittenDates('el 10 de diciembre',{tipo:'fechas',desde:'2026-12-10'},now,zone)).toBe('ok');
    expect(checkWrittenDates('el 5 de enero',{tipo:'fechas',desde:'2027-01-05'},now,zone)).toBe('ok');
    expect(checkWrittenDates('el 10 de diciembre de 2027',{tipo:'fechas',desde:'2026-12-10'},now,zone)).toBe('mismatch');
    expect(checkWrittenDates('del 20/11 al 5/12',{tipo:'fechas',desde:'2026-11-20',hasta:'2026-12-06'},now,zone)).toBe('mismatch');
    expect(checkWrittenDates('del 20/11 al 5/12',{tipo:'meses',meses:[11,12]},now,zone)).toBe('mismatch');
    expect(checkWrittenDates('el 31 de febrero',{tipo:'fechas',desde:'2026-03-03'},now,zone)).toBe('impossible');
  });
  it('the proposal marker round-trips and rejects anything else',()=>{
    const p={first:'2026-11-24',last:'2026-11-30',kinds:['final','examen'] as AgendaKind[],destino:'ambos' as const,notes:true,defaulted:false};
    expect(parseProposal(proposalMarker(p))).toEqual(p);
    for(const bad of ['','[agenda propuesta: del=2026-11-24]','[agenda propuesta: del=2026-02-31; al=2026-03-02; tipos=; destino=calendar; notas=0; def=0]',
      '[agenda propuesta: del=2026-11-30; al=2026-11-24; tipos=; destino=calendar; notas=0; def=0]','[agenda propuesta: del=2026-11-24; al=2026-11-30; tipos=final;x; destino=calendar; notas=0; def=0]',
      '[agenda propuesta: del=2026-11-24; al=2026-11-30; tipos=cualquiera; destino=calendar; notas=0; def=0]','Hola [agenda propuesta: del=2026-11-24; al=2026-11-30; tipos=; destino=calendar; notas=0; def=0]'])
      expect(parseProposal(bad)).toBeUndefined();
    expect(parseProposal(undefined)).toBeUndefined();
  });
});

describe('contract with Gemini',()=>{
  const ok={kind:'agenda',periodo:{tipo:'semana_que_viene'},tipos:[{tipo:'final',cita:'finales'}],destino:'ambos',certeza:'alta'};
  it('accepts the structured form and every period type',()=>{
    expect(interpretationSchema.parse(ok)).toEqual(ok);
    for(const periodo of [{tipo:'hoy'},{tipo:'mañana'},{tipo:'pasado_mañana'},{tipo:'esta_semana'},{tipo:'este_mes'},{tipo:'mes_que_viene'},{tipo:'hasta_fin_de_mes'},{tipo:'proximos_dias',n:92},{tipo:'proximos_dias',n:1},
      {tipo:'meses',meses:[11,12]},{tipo:'fechas',desde:'2026-11-20',hasta:'2026-12-05'},{tipo:'sin_periodo'}])
      expect(agendaSchema.safeParse({...ok,periodo}).success,JSON.stringify(periodo)).toBe(true);
  });
  it('rejects RFC3339 instants, unknown kinds, n outside 1–92, months outside 1–12 and unknown fields',()=>{
    const bad=(patch:Record<string,unknown>)=>agendaSchema.safeParse({...ok,...patch}).success;
    expect(bad({periodo:{tipo:'fechas',desde:'2026-11-20T03:00:00Z',hasta:'2026-12-05'}})).toBe(false);
    expect(bad({periodo:{tipo:'fechas',desde:'2026-11-20',hasta:'2026-12-05T00:00:00-03:00'}})).toBe(false);
    expect(bad({periodo:{tipo:'proximos_dias',n:0}})).toBe(false);expect(bad({periodo:{tipo:'proximos_dias',n:93}})).toBe(false);expect(bad({periodo:{tipo:'proximos_dias',n:1.5}})).toBe(false);
    expect(bad({periodo:{tipo:'meses',meses:[0]}})).toBe(false);expect(bad({periodo:{tipo:'meses',meses:[13]}})).toBe(false);expect(bad({periodo:{tipo:'meses',meses:[]}})).toBe(false);
    expect(bad({periodo:{tipo:'siempre'}})).toBe(false);
    expect(bad({tipos:[{tipo:'tarea',cita:'tareas'}]})).toBe(false);expect(bad({tipos:[{tipo:'final',cita:''}]})).toBe(false);expect(bad({tipos:[{tipo:'final'}]})).toBe(false);
    expect(bad({destino:'todo'})).toBe(false);expect(bad({certeza:'media'})).toBe(false);expect(bad({owner:'x'})).toBe(false);expect(bad({periodo:{tipo:'hoy',start:'2026-11-20T03:00:00Z'}})).toBe(false);
  });
  it('the JSON schema stays small and without constructs the API rejects',()=>{
    const json=JSON.stringify(z.toJSONSchema(interpretationSchema));
    expect(Buffer.byteLength(json)).toBeLessThan(12*1024);
    for(const forbidden of ['"$ref"','"$defs"','"definitions"','"$dynamicRef"'])expect(json).not.toContain(forbidden);
    expect(json).toContain('"semana_que_viene"');expect(json).toContain('certeza');
  });
  it('the request carries the new rules and none of the old range arithmetic; the answer is validated',async()=>{
    const fetcher=vi.fn<typeof fetch>(async()=>new Response(JSON.stringify({candidates:[{finishReason:'STOP',content:{parts:[{text:JSON.stringify(ok)}]}}]})));
    const input:LlmInput={text:'la semana que viene',now:'2026-11-24T12:00:00-03:00',timezone:zone,history:[],memories:[]};
    expect(await new GeminiInterpreter({apiKey:'fake_test_key_not_real',model:'gemini-test',fetch:fetcher}).interpret(input)).toEqual(ok);
    const body=JSON.parse(String(fetcher.mock.calls[0]![1]?.body)) as {systemInstruction:{parts:Array<{text:string}>}};
    const prompt=body.systemInstruction.parts[0]!.text;
    for(const fragment of ['kind agenda','esta semana va de hoy al domingo','Nunca devuelvas horas ni instantes RFC3339 en la agenda','No heredes tipos del historial','certeza: baja','un «y…» que no nombre un período'])expect(prompt).toContain(fragment);
    for(const gone of ['Esta semana y la que viene son 14 días desde hoy','priorizá query agenda.search','calculá vos start y end de hoy','Por defecto un día va de 00:00 a 00:00'])expect(prompt).not.toContain(gone);
  });
});
