import { PGlite } from '@electric-sql/pglite';
import { afterAll,beforeAll,beforeEach,describe,expect,it,vi } from 'vitest';
import { adapter,migrate,ownerA,ownerB,seed } from './helpers/database.js';
import { ScriptedInterpreter } from './helpers/scripted-llm.js';
import { corpus } from './fixtures/agenda-corpus.js';
import { asUser } from '../src/providers/database.js';
import { ConversationEngine } from '../src/assistant/conversation.js';
import { agendaKeywords,checkWrittenDates,composeAgenda,legacyExamKinds,periodToRange } from '../src/assistant/agenda.js';
import type { ActionPort,AssistantContext,CalendarQuery,CalendarReadResult,Interpretation } from '../src/assistant/contracts.js';
import type { NoteSearch,NotesService } from '../src/notes/service.js';
import { CalendarError,GoogleHttp } from '../src/calendar/http.js';
import { NotesError } from '../src/notes/github.js';
import { safeLogRecord } from '../src/logging.js';
import type { Queryable } from '../src/providers/database.js';
import { CalendarOAuth } from '../src/calendar/oauth.js';
import { CalendarService } from '../src/calendar/service.js';

// T-041: the interpreter is now simulated with the corpus (tests/fixtures/agenda-corpus.ts): each phrase gets the structured
// output Gemini is expected to return, and the backend produces the result asserted below. Phrases outside the corpus keep
// the old `next` output. Every assertion on what the user sees is unchanged; the mapping old test -> corpus ID is in T-041.
const now=new Date('2026-11-23T15:00:00Z'),zone='America/Argentina/Cordoba';
describe('agenda routing and source fidelity',()=>{
  let db:PGlite,ctx:AssistantContext,seq=0,next:Interpretation;
  const calendar=vi.fn<(client:Queryable,ctx:AssistantContext,query:CalendarQuery)=>Promise<CalendarReadResult>>(async()=>({status:'ok',text:'- 21/11, 09:00 · Final de Análisis 3',stored:'private ref'}));
  const findDates=vi.fn<(client:Queryable,ctx:AssistantContext,q:string)=>Promise<NoteSearch>>(async()=>({results:[{path:'Facultad/Analisis 3/Fecha Parcial',snippet:'Parcial: 20/11/2026',excerpt:'Parcial: 20/11/2026'}],partial:false}));
  const generated=vi.fn(async()=>'El final es el 20/11/2026 (fecha inventada 22/12/2026).');
  const execute=vi.fn(async()=>({text:'Acción confirmada.'}));
  const logs:Record<string,unknown>[]=[];
  const engine=(provider:ActionPort={queryResult:calendar,execute})=>new ConversationEngine(adapter(db),new ScriptedInterpreter(corpus,()=>next),provider,{notes:{findDates} as unknown as NotesService,notesAnswer:{answer:generated},now:()=>now,llmBudgetTokens:100,log:entry=>logs.push(safeLogRecord(entry))});
  const say=(text:string,id=`agenda-${seq++}`)=>engine().respond(ctx,{text,id,kind:'text',receivedAt:now});
  beforeAll(async()=>{
    db=new PGlite();await migrate(db);await seed(db);
    await db.exec(`INSERT INTO nexo.usage_budgets(owner_id,metric,unit,limit_amount) SELECT owner_id,'llm_tokens','tokens',100000 FROM (VALUES(NULL::uuid),('${ownerA}'::uuid),('${ownerB}'::uuid)) owners(owner_id)`);
    const row=(await db.query<{id:string;identity_id:string}>(`INSERT INTO nexo.conversations(owner_id,identity_id) SELECT owner_id,id FROM nexo.channel_identities WHERE owner_id=$1 RETURNING id,identity_id`,[ownerA])).rows[0]!;
    ctx={userId:ownerA,conversationId:row.id,identityId:row.identity_id};
    await db.query('UPDATE nexo.assistant_settings SET timezone=$1',[zone]);
  });
  beforeEach(async()=>{await db.exec("UPDATE nexo.assistant_operations SET status='cancelled' WHERE status='pending'");calendar.mockClear();findDates.mockClear();generated.mockClear();execute.mockClear();logs.length=0;next={kind:'query',query:{type:'notes.search',fields:{q:'final analisis 3'}}};});
  afterAll(async()=>{await db.close();});
  const json=(body:unknown,status=200)=>new Response(JSON.stringify(body),{status,headers:{'content-type':'application/json'}});
  async function realCalendar(fetcher:typeof fetch) {
    const oauth=new CalendarOAuth(adapter(db),{clientId:'test-client',clientSecret:'fake-client-secret',redirectUri:'http://localhost:3000/oauth/calendar/callback',encryptionKey:Buffer.alloc(32,7).toString('base64')},new GoogleHttp(fetcher,async()=>{}));
    await asUser(adapter(db),ownerA,c=>c.query(`INSERT INTO nexo.calendar_connections(owner_id,credentials,expires_at) VALUES($1,$2,$3)
      ON CONFLICT(owner_id) DO UPDATE SET credentials=excluded.credentials,expires_at=excluded.expires_at`,[ownerA,oauth.cipher.encrypt(ownerA,{access:'fake-access-A',refresh:'fake-refresh-A'}),new Date(Date.now()+3600000)]));
    return new CalendarService(oauth);
  }
  it('real regression: finales queries Calendar even after notes.search; Fecha Parcial stays a literal parcial, and conflicting sources both survive',async()=>{
    const reply=await say('decime los finales de análisis 3 dentro de noviembre y diciembre');
    expect(calendar).toHaveBeenCalledOnce();expect(findDates).toHaveBeenCalledOnce();
    const c=calendar.mock.calls[0] as unknown as [unknown,AssistantContext,CalendarQuery];
    expect(c[1].userId).toBe(ownerA);expect(c[2]).toMatchObject({type:'calendar.list',fields:{start:'2026-11-01T03:00:00.000Z',end:'2027-01-01T03:00:00.000Z',timezone:zone}});
    expect(findDates.mock.calls[0]![2]).toBe('analisis 3');
    expect(reply).toContain('Calendar ·');expect(reply).toContain('21/11, 09:00 · Final de Análisis 3');
    expect(reply).toContain('Nota «Facultad/Analisis 3/Fecha Parcial»: «Parcial: 20/11/2026»');
    expect(reply).not.toContain('El final es el 20/11');expect(reply).not.toContain('22/12');expect(generated).not.toHaveBeenCalled();
    expect(logs).toEqual([{code:'agenda_sources',calendar:'ok',notes:'ok',noteCount:1}]);
    const stored=(await asUser(adapter(db),ownerA,c=>c.query('SELECT reply_text FROM nexo.assistant_turns WHERE message_id=$1',[`agenda-${seq-1}`]))).rows[0]?.reply_text;
    expect(stored).toBe('[Agenda consultada: Calendar=ok; notas=ok; referencias=1]');
    expect(JSON.stringify(stored)).not.toContain('Parcial');
  });
  it('everyday agenda is Calendar only (no notes) with an explicit default window, while duplicate delivery does not query twice',async()=>{
    // C02: Gemini answers with an agenda without a period; the backend uses its 30-day default and says so.
    const first=await say('¿qué tengo?', 'agenda-duplicate');
    expect(first).toContain('sin rango indicado: próximos 30 días');
    const again=await say('¿qué tengo?', 'agenda-duplicate');
    expect(again).toContain('[Agenda consultada:');expect(calendar).toHaveBeenCalledOnce();expect(findDates).not.toHaveBeenCalled();expect(first).not.toContain('Notas ·');
  });
  it('natural deadline and agenda questions query Calendar even after a notes-only interpretation; without an exam kind, no notes',async()=>{
    for(const text of ['¿Cuáles son las fechas de entrega?','mostrame agenda','revisá el calendario de mañana','¿qué plazos tengo?','Necesito saber el día de mi entrega']) {
      const before=calendar.mock.calls.length;
      const reply=await say(text);
      expect(calendar.mock.calls.length).toBe(before+1);expect(findDates).not.toHaveBeenCalled();
      expect(reply).toContain('Calendar ·');expect(reply).not.toContain('Notas ·');
    }
  });
  // Live T-035 2026-11-24 after 42fc10e: «¿y esta semana cuáles tengo?» was not an agenda read, fell to calendar.list and
  // Gemini's 14-day bounds won («del 24/11 al 7/12»). On Monday 23/11 «esta semana» is 23/11 to 29/11.
  it('«¿y esta semana cuáles tengo?» and variants are agenda reads with the week range, over Gemini bounds',async()=>{
    await say('¿qué tengo?');calendar.mockClear();
    for(const text of ['¿y esta semana cuáles tengo?','qué tengo esta semana','esta semana qué tengo','cuáles tengo esta semana','¿Y esta semana?']) {
      const before=calendar.mock.calls.length;
      const reply=await say(text);
      expect(calendar.mock.calls.length).toBe(before+1);
      expect((calendar.mock.calls.at(-1) as unknown as [unknown,unknown,CalendarQuery])[2].fields).toMatchObject({start:'2026-11-23T03:00:00.000Z',end:'2026-11-30T03:00:00.000Z'});
      expect(reply).toContain('Calendar · del 23/11 al 29/11');expect(reply).not.toContain('6/12');expect(reply).not.toContain('Notas ·');
    }
    // C64, C65: a study question and a reminder never reach Calendar (the model routes them elsewhere).
    for(const text of ['qué tengo que estudiar esta semana','recordame esta semana pagar la luz']) {
      calendar.mockClear();
      expect(await say(text)).not.toContain('Calendar ·');expect(calendar).not.toHaveBeenCalled();
    }
  });
  it('a follow-up does not inherit the previous kind filter; «y …» is agenda only when it names a week, a month or a range',async()=>{
    await say('¿qué finales tengo?');calendar.mockClear();findDates.mockClear();
    const reply=await say('¿y esta semana cuáles tengo?');
    const fields=(calendar.mock.calls[0] as unknown as [unknown,unknown,CalendarQuery])[2].fields;
    expect(fields).toMatchObject({start:'2026-11-23T03:00:00.000Z',end:'2026-11-30T03:00:00.000Z'});expect(fields._titleWords).toBeUndefined();
    expect(findDates).not.toHaveBeenCalled();expect(reply).not.toContain('Notas ·');
    for(const text of ['¿y el mail de Juan?','y el correo de la facultad?','¿y vos cómo estás?','y eso?']) {
      calendar.mockClear();
      expect(await say(text)).not.toContain('Calendar ·');expect(calendar).not.toHaveBeenCalled();
    }
    for(const text of ['¿y esta semana?','¿y el mes que viene?','y los próximos 10 días?']) {
      calendar.mockClear();
      expect(await say(text)).toContain('Calendar ·');expect(calendar).toHaveBeenCalledOnce();
    }
    // Even when the interpreter answers with a reply, «¿y el mail de Juan?» never reaches Calendar.
    calendar.mockClear();
    expect(await say('¿y el mail de Juan?')).not.toContain('Calendar ·');expect(calendar).not.toHaveBeenCalled();
  });
  it('the generic path also uses the range the user wrote: «esta semana» is the week, never the interpreter bounds',async()=>{
    const single=vi.fn<(client:Queryable,ctx:AssistantContext,query:CalendarQuery)=>Promise<{text:string;stored:string}>>(async()=>({text:'Lista.',stored:'Lista.'}));
    await engine({query:single,queryResult:calendar,execute}).respond(ctx,{text:'mostrá los eventos de esta semana',id:'agenda-generic-week',kind:'text',receivedAt:now});
    expect(calendar.mock.calls[0]![2].fields).toMatchObject({start:'2026-11-23T03:00:00.000Z',end:'2026-11-30T03:00:00.000Z'});
    // Without a period the backend's own default applies (30 days from today), not the model's 14-day bounds (C18).
    await engine({query:single,queryResult:calendar,execute}).respond(ctx,{text:'mostrá los eventos',id:'agenda-generic-none',kind:'text',receivedAt:now});
    expect(calendar.mock.calls[1]![2].fields).toMatchObject({start:'2026-11-23T03:00:00.000Z',end:'2026-12-23T03:00:00.000Z'});
    expect(single).not.toHaveBeenCalled();
  });
  it('a validated agenda.search (previous shape) is sufficient for a read even when the wording has no lexical trigger',async()=>{
    next={kind:'query',query:{type:'agenda.search',fields:{start:'2026-11-25T03:00:00Z',end:'2026-11-26T03:00:00Z'}}};
    const reply=await say('¿Y mis compromisos hoy?');
    expect(calendar).toHaveBeenCalledOnce();expect(findDates).not.toHaveBeenCalled();expect(reply).toContain('Calendar ·');expect(reply).not.toContain('Decime qué evento');
    expect(logs).toContainEqual({code:'agenda_legacy_shape',shape:'agenda.search',count:1});
  });
  it('calendar.get joins both sources for a date question but preserves a standalone event read',async()=>{
    const single=vi.fn<(client:Queryable,ctx:AssistantContext,query:CalendarQuery)=>Promise<{text:string;stored:string}>>(async()=>({text:'Evento puntual consultado.',stored:'Evento puntual consultado.'}));
    const provider:ActionPort={query:single,queryResult:calendar,execute};
    next={kind:'query',query:{type:'calendar.get',fields:{eventId:'synthetic-event'}}};
    const dateReply=await engine(provider).respond(ctx,{text:'Necesito saber el día de mi entrega',id:'agenda-get-date',kind:'text',receivedAt:now});
    expect(dateReply).toContain('Calendar ·');expect(dateReply).not.toContain('Notas ·');expect(calendar).toHaveBeenCalledOnce();expect(findDates).not.toHaveBeenCalled();expect(single).not.toHaveBeenCalled();
    calendar.mockClear();findDates.mockClear();
    const singleReply=await engine(provider).respond(ctx,{text:'mostrame el evento puntual',id:'agenda-get-single',kind:'text',receivedAt:now});
    expect(singleReply).toBe('Evento puntual consultado.');expect(single).toHaveBeenCalledOnce();expect(single.mock.calls[0]![2]).toMatchObject({type:'calendar.get',fields:{eventId:'synthetic-event'}});
    expect(calendar).not.toHaveBeenCalled();expect(findDates).not.toHaveBeenCalled();
  });
  it('preserves both explicit days across named months without LLM range fields',async()=>{
    await say('mostrame agenda del 20 de noviembre al 5 de diciembre');
    expect(calendar.mock.calls[0]![2].fields).toEqual({start:'2026-11-20T03:00:00.000Z',end:'2026-12-06T03:00:00.000Z',timezone:zone});
    expect(periodToRange({tipo:'fechas',desde:'2026-11-20',hasta:'2026-12-05'},now,zone)).toMatchObject({start:'2026-11-20T03:00:00.000Z',end:'2026-12-06T03:00:00.000Z'});
    // «31 de noviembre» does not exist: the certainty drops and the backend asks (C33) instead of listing.
    calendar.mockClear();
    expect(checkWrittenDates('del 31 de noviembre al 5 de diciembre',{tipo:'fechas',desde:'2026-11-30',hasta:'2026-12-05'},now,zone)).toBe('impossible');
    expect(await say('del 31 de noviembre al 5 de diciembre')).toBe('Entendí que querés ver la agenda: del 30/11 al 5/12, ¿es así?');
    expect(calendar).not.toHaveBeenCalled();
  });
  it('real Calendar adapter keeps permission errors, absent connection and successful empty results distinct in reply/history/logs',async()=>{
    const provider=await realCalendar(async()=>json({error:{errors:[{reason:'forbidden'}]}},403));
    const reply=await engine(provider).respond(ctx,{text:'¿cuándo es el parcial de análisis 3?',id:'agenda-real-permission',kind:'text',receivedAt:now});
    expect(reply).toContain('Calendar no disponible: Google rechazó el permiso');expect(reply).toContain('Parcial: 20/11/2026');
    expect(logs.at(-1)).toEqual({code:'agenda_sources',calendar:'unavailable',notes:'ok',noteCount:1});
    const stored=(await asUser(adapter(db),ownerA,c=>c.query('SELECT reply_text FROM nexo.assistant_turns WHERE message_id=$1',['agenda-real-permission']))).rows[0]?.reply_text;
    expect(stored).toContain('Calendar=unavailable');expect(stored).not.toContain('Calendar=ok');
    await asUser(adapter(db),ownerA,c=>c.query('DELETE FROM nexo.calendar_connections WHERE owner_id=$1',[ownerA]));
    expect(await asUser(adapter(db),ownerA,c=>provider.queryResult(c,ctx,{type:'calendar.list',fields:{start:'2026-11-23T03:00:00Z',end:'2026-11-24T03:00:00Z',timezone:zone}}))).toMatchObject({status:'not_connected',code:'not_connected'});
    const empty=await realCalendar(async()=>json({items:[]}));
    expect(await asUser(adapter(db),ownerA,c=>empty.queryResult(c,ctx,{type:'calendar.list',fields:{start:'2026-11-23T03:00:00Z',end:'2026-11-24T03:00:00Z',timezone:zone}}))).toMatchObject({status:'ok',text:'No hay eventos en ese intervalo.'});
  });
  it('real Calendar adapter: asked for finales, Calendar lists only finales (says when there are none) while the notes final stays visible',async()=>{
    const urls:URL[]=[];
    const provider=await realCalendar(async(req)=>{urls.push(new URL(String(req)));return json({items:[{id:'synthetic-partial',status:'confirmed',etag:'"synthetic-v1"',summary:'Parcial de Análisis 3',start:{dateTime:'2026-11-25T13:00:00Z'},end:{dateTime:'2026-11-25T14:00:00Z'}}]});});
    findDates.mockResolvedValueOnce({results:[{path:'Facultad/Análisis 3/Final',snippet:'Final: 26/11/2026',excerpt:'Final: 26/11/2026'}],partial:false});
    const reply=await engine(provider).respond(ctx,{text:'decime los finales de análisis 3 del 20 de noviembre al 5 de diciembre',id:'agenda-real-inverse',kind:'text',receivedAt:now});
    expect(reply).toContain('Calendar · del 20/11 al 5/12');expect(reply).not.toContain('Parcial de Análisis 3');
    expect(reply).toContain('En Calendar no hay eventos con "final" entre el 20/11 y el 5/12.');expect(reply).toContain('Nota «Facultad/Análisis 3/Final»: «Final: 26/11/2026»');
    expect(urls[0]!.searchParams.get('timeMin')).toBe('2026-11-20T03:00:00.000Z');expect(urls[0]!.searchParams.get('timeMax')).toBe('2026-12-06T03:00:00.000Z');
    expect(logs.at(-1)).toMatchObject({calendar:'ok',notes:'ok'});
  });
  // Live T-035 retest 2026-11-24: «decime los finales que tenemos en noviembre y diciembre» listed the whole agenda,
  // showed ISO instants and the zone, started at 07:00 instead of local midnight, and quoted bare note lines.
  it('live 1+2+3: finales with no Calendar match says so in human dates, no ISO or zone, whole months from Córdoba midnight',async()=>{
    const urls:URL[]=[];
    const provider=await realCalendar(async(req)=>{urls.push(new URL(String(req)));return json({items:[
      {id:'w1',status:'confirmed',etag:'"v1"',summary:'Trabajo',start:{dateTime:'2026-11-25T12:00:00Z'},end:{dateTime:'2026-11-25T20:00:00Z'}},
      {id:'w2',status:'confirmed',etag:'"v1"',summary:'Cumple de Bian',start:{date:'2026-12-02'},end:{date:'2026-12-03'}},
      {id:'w3',status:'confirmed',etag:'"v1"',summary:'Finalizar informe',start:{dateTime:'2026-12-04T12:00:00Z'},end:{dateTime:'2026-12-04T13:00:00Z'}}]});});
    // The model no longer sends instants at all: the months written by the user become whole local months (C23).
    const reply=await engine(provider).respond(ctx,{text:'decime los finales que tenemos en noviembre y diciembre',id:'agenda-live-finales',kind:'text',receivedAt:now});
    expect(urls[0]!.searchParams.get('timeMin')).toBe('2026-11-01T03:00:00.000Z');expect(urls[0]!.searchParams.get('timeMax')).toBe('2027-01-01T03:00:00.000Z');
    expect(reply).toContain('Calendar · del 1/11 al 31/12');
    expect(reply).toContain('En Calendar no hay eventos con "final" entre el 1/11 y el 31/12.');
    for(const t of ['Trabajo','Bian','Finalizar informe','eventos más'])expect(reply).not.toContain(t);
    expect(reply).not.toMatch(/\d{4}-\d{2}-\d{2}|T\d{2}:\d{2}|America\/|Cordoba|→/);
  });
  it('a request without a kind («¿qué tengo esta semana?») keeps every Calendar event, finals and parciales included',async()=>{
    const seen:CalendarQuery[]=[];
    const real=await realCalendar(async()=>json({items:[
      {id:'a',status:'confirmed',etag:'"v1"',summary:'Final de Física',start:{dateTime:'2026-11-26T12:00:00Z'},end:{dateTime:'2026-11-26T15:00:00Z'}},
      {id:'b',status:'confirmed',etag:'"v1"',summary:'Parcial de Química',start:{dateTime:'2026-11-27T12:00:00Z'},end:{dateTime:'2026-11-27T14:00:00Z'}},
      {id:'c',status:'confirmed',etag:'"v1"',summary:'Trabajo',start:{dateTime:'2026-11-25T12:00:00Z'},end:{dateTime:'2026-11-25T20:00:00Z'}},
      {id:'d',status:'confirmed',etag:'"v1"',summary:'Cumple de Bian',start:{date:'2026-11-28'},end:{date:'2026-11-29'}}]}));
    const provider:ActionPort={execute,queryResult:(c,x,q)=>{seen.push(q);return real.queryResult(c,x,q);}};
    for(const [i,text] of ['¿qué tengo esta semana?','mostrame mi agenda de noviembre'].entries()) {
      seen.length=0;
      const reply=await engine(provider).respond(ctx,{text,id:`agenda-no-kind-${i}`,kind:'text',receivedAt:now});
      expect(seen[0]!.fields._titleWords).toBeUndefined();
      for(const title of ['Final de Física','Parcial de Química','Trabajo','Cumple de Bian'])expect(reply).toContain(title);
      expect(reply).not.toContain('En Calendar no hay eventos con');
    }
  });
  it('a Calendar final is listed alone when the user asks for finales; parciales and other events stay out',async()=>{
    const provider=await realCalendar(async()=>json({items:[
      {id:'a',status:'confirmed',etag:'"v1"',summary:'Final de Física',start:{dateTime:'2026-12-10T12:00:00Z'},end:{dateTime:'2026-12-10T15:00:00Z'}},
      {id:'b',status:'confirmed',etag:'"v1"',summary:'Parcial de Química',start:{dateTime:'2026-11-27T12:00:00Z'},end:{dateTime:'2026-11-27T14:00:00Z'}},
      {id:'c',status:'confirmed',etag:'"v1"',summary:'Trabajo',start:{dateTime:'2026-11-25T12:00:00Z'},end:{dateTime:'2026-11-25T20:00:00Z'}}]}));
    const reply=await engine(provider).respond(ctx,{text:'decime los finales que tenemos en noviembre y diciembre',id:'agenda-live-one-final',kind:'text',receivedAt:now});
    expect(reply).toContain('Final de Física');expect(reply).not.toContain('Parcial de Química');expect(reply).not.toContain('Trabajo');
  });
  it('the kind rule (legacy detection over the user text): plurals, «examen», and singular only before a subject',async()=>{
    // Was agendaKinds; the detector is now only the validator of what Gemini quotes (kindEvidence), and legacyExamKinds
    // applies the same evidence rule to the text for previous-shape answers. Same phrases, same results.
    const agendaKinds=legacyExamKinds;
    expect(agendaKinds('decime los finales que tenemos en noviembre y diciembre')).toEqual(['final']);
    expect(agendaKinds('cuándo es el final de Análisis 3')).toEqual(['final']);
    expect(agendaKinds('qué tengo al final del mes')).toEqual([]);
    expect(agendaKinds('hasta el final de diciembre')).toEqual([]);
    expect(agendaKinds('parciales y exámenes de diciembre')).toEqual(['parcial','examen']);
    // Review of b68ce3f: «the end of …» never filters.
    for(const phrase of ['qué tengo para el final de la semana','agenda hasta el final de este mes','decime todo hasta el final de todo','qué hay en el parcial de la materia','cuándo es el final de cada cuatrimestre'])expect(agendaKinds(phrase)).toEqual([]);
    expect(agendaKinds('cuándo es el parcial de Química')).toEqual(['parcial']);
  });
  it('an impossible written date asks again instead of silently using the model\'s range; a text without a period gets the 30-day default',async()=>{
    // C31, C32, C35: written dates that do not exist, or an inverted range, ask (never list).
    for(const text of ['qué tengo el 31 de febrero','mostrame la agenda del 31/02','qué finales tengo de diciembre a noviembre']) {
      calendar.mockClear();
      expect(await say(text)).toMatch(/^Entendí que querés ver la agenda/);expect(calendar).not.toHaveBeenCalled();
    }
    // C29, C39: no period named -> 30 days; «al final del mes» -> today to the end of the month, no kind filter.
    expect(await say('qué tengo en la agenda')).toContain('Calendar · del 23/11 al 22/12');
    calendar.mockClear();
    expect(await say('qué tengo al final del mes')).toContain('Calendar · del 23/11 al 30/11');
    expect(calendar.mock.calls[0]![2].fields._titleWords).toBeUndefined();
  });
  it('live 4: a bare dated note line is quoted with the line that names it; a title-only «Parcial» keeps its kind',()=>{
    const out=composeAgenda({start:'2026-11-01T03:00:00.000Z',end:'2027-01-01T03:00:00.000Z',label:'del 1/11 al 31/12',defaulted:false},'En Calendar no hay eventos con "final" entre el 1/11 y el 31/12.',
      {results:[{path:'Facultad/Física/Fechas',snippet:'',excerpt:'',datedLines:['Fecha: 21 de noviembre, 9 hs'],datedContext:['Final de Física'],omittedLines:0},
        {path:'Facultad/Analisis 3/Fecha Parcial',snippet:'',excerpt:'',datedLines:['Fecha: 20/11'],datedContext:[undefined],omittedLines:0}],partial:false});
    expect(out).toContain('Nota «Facultad/Física/Fechas»: «Final de Física» → «Fecha: 21 de noviembre, 9 hs»');
    expect(out).toContain('Nota «Facultad/Analisis 3/Fecha Parcial»: «Fecha: 20/11»');
    expect(out).not.toMatch(/Final[^\n]*Fecha Parcial|Fecha Parcial[^\n]*final/i);
  });
  it('technical dates and conceptual or shopping agenda questions do not force either provider',async()=>{
    for(const text of ['¿Cómo formatear fechas?','¿Qué es un calendario?','¿Qué agenda me recomendás comprar?','¿Qué fecha es hoy?']) {
      expect(await say(text)).toBe('Respuesta sin proveedores.');
    }
    expect(calendar).not.toHaveBeenCalled();expect(findDates).not.toHaveBeenCalled();
  });
  it('Calendar failure does not hide notes; missing note provider does not hide Calendar',async()=>{
    calendar.mockRejectedValueOnce(new CalendarError('permission'));
    expect(await say('¿cuándo es el parcial de análisis 3?')).toContain('Parcial: 20/11/2026');
    expect(findDates).toHaveBeenCalledOnce();
    findDates.mockRejectedValueOnce(new NotesError('not_connected'));
    const reply=await say('¿qué finales tengo?');
    expect(reply).toContain('Final de Análisis 3');expect(reply).toContain('Tus notas todavía no están conectadas');
  });
  it('empty and partial sources are distinguished; a partial note search is explicit',async()=>{
    calendar.mockResolvedValueOnce({status:'ok',text:'No hay eventos en ese intervalo.',stored:''});
    findDates.mockResolvedValueOnce({results:[],partial:false});
    const empty=await say('¿qué parciales tengo mañana?');expect(empty).toContain('No hay eventos');expect(empty).toContain('No encontré referencias fechadas');
    findDates.mockResolvedValueOnce({results:[{path:'Fecha Parcial',snippet:'20/11',excerpt:'20/11'}],partial:true});
    expect(await say('¿qué parciales tengo hoy?')).toContain('Búsqueda parcial');
  });
  it('conceptual questions, dated writes and pending confirmations retain their normal paths',async()=>{
    expect(await say('¿Qué es un examen?')).toBe('Un examen evalúa conocimientos.');
    expect(await say('agendá un parcial el 25/11')).toContain('Preparé una propuesta');
    expect(await say('sí')).toBe('Acción confirmada.');expect(execute).toHaveBeenCalledOnce();
    expect(calendar).not.toHaveBeenCalled();expect(findDates).not.toHaveBeenCalled();
  });
  it('invalid, ambiguous and overlong ranges ask for clarification without claiming provider results',async()=>{
    // C27: a period without what its type needs asks for the interval.
    expect(await say('¿qué tengo el viernes?')).toContain('Qué intervalo');
    // Previous shape with a range over 92 days: the cap message names the maximum and offers it (C30 is the structured form).
    next={kind:'query',query:{type:'agenda.search',fields:{start:'2026-11-01T03:00:00Z',end:'2027-05-01T03:00:00Z'}}};
    expect(await say('mostrame mi agenda')).toContain('92 días');expect(calendar).not.toHaveBeenCalled();expect(findDates).not.toHaveBeenCalled();
  });
});

it('notes keywords and ranges: periods become local days, conceptual or write phrases are the model\'s job (C28, C72, C67, C68)',()=>{
  expect(agendaKeywords('decime los finales de análisis 3 dentro de noviembre y diciembre')).toBe('analisis 3');
  expect(periodToRange({tipo:'mañana'},now,zone)).toMatchObject({start:'2026-11-24T03:00:00.000Z',end:'2026-11-25T03:00:00.000Z'});
  expect(checkWrittenDates('qué tengo el 31/02',{tipo:'fechas',desde:'2026-03-03'},now,zone)).toBe('impossible');
  const range=periodToRange({tipo:'sin_periodo'},now,zone)!;
  const answer=composeAgenda(range,'No hay eventos.',{results:[{path:'Fecha Parcial',snippet:'20/11',excerpt:'20/11'}],partial:false});
  expect(answer).toContain('Nota «Fecha Parcial»: «20/11»');expect(answer).not.toContain('Conservo lo que dice');expect(answer).not.toContain('etiqueta ambigua');expect(answer.length).toBeLessThanOrEqual(4000);
});
// Live T-035 retest 2026-11-24 («¿Y esta semana cuáles tengo?»): week ranges, notes only for exam kinds and inside the range, no fixed paragraph.
it('«esta semana» on a Tuesday ends on Sunday; «la semana que viene» is next Monday to Sunday; «próximos 7 días» is 7 days counting today',()=>{
  const tuesday=new Date('2026-11-24T15:00:00Z');
  expect(periodToRange({tipo:'esta_semana'},tuesday,zone)).toMatchObject({start:'2026-11-24T03:00:00.000Z',end:'2026-11-30T03:00:00.000Z',label:'del 24/11 al 29/11'});
  expect(periodToRange({tipo:'semana_que_viene'},tuesday,zone)).toMatchObject({start:'2026-11-30T03:00:00.000Z',end:'2026-12-07T03:00:00.000Z',label:'del 30/11 al 6/12'});
  expect(periodToRange({tipo:'semana_que_viene'},tuesday,zone)).toMatchObject({label:'del 30/11 al 6/12'});
  expect(periodToRange({tipo:'proximos_dias',n:7},tuesday,zone)).toMatchObject({label:'del 24/11 al 30/11'});
  const sunday=new Date('2026-11-29T15:00:00Z'),monday=new Date('2026-11-30T15:00:00Z');
  expect(periodToRange({tipo:'esta_semana'},sunday,zone)).toMatchObject({label:'el 29/11'});
  expect(periodToRange({tipo:'esta_semana'},monday,zone)).toMatchObject({label:'del 30/11 al 6/12'});
  expect(periodToRange({tipo:'semana_que_viene'},sunday,zone)).toMatchObject({label:'del 30/11 al 6/12'});
});
it('notes: only lines dated inside an explicit range or with no recognisable date; no fixed paragraph',()=>{
  const week=periodToRange({tipo:'esta_semana'},new Date('2026-11-24T15:00:00Z'),zone)!;
  const answer=composeAgenda(week,'- Jueves 26/11, 09:00 a 10:00 · Final física 3 · Facultad',{results:[
    {path:'Facultad/Fechas',snippet:'',excerpt:'',datedLines:['Parcial OAE: 25/11/2026','Final Física: 10 de diciembre','Parcial viejo: 2026-10-01','Fecha: 27 de noviembre'],datedContext:[undefined,undefined,undefined,'Parcial Aco2'],omittedLines:0},
    {path:'Facultad/Otra',snippet:'',excerpt:'',datedLines:['Final: 14/12/2026'],datedContext:[undefined],omittedLines:0},
    {path:'Facultad/Sin fecha clara',snippet:'',excerpt:'',datedLines:['Entrega semana 13/45'],datedContext:[undefined],omittedLines:0}],partial:false});
  expect(answer).toContain('«Parcial OAE: 25/11/2026»');expect(answer).toContain('«Parcial Aco2» → «Fecha: 27 de noviembre»');
  expect(answer).toContain('«Entrega semana 13/45»');
  for(const t of ['10 de diciembre','2026-10-01','Facultad/Otra','omitida'])expect(answer).not.toContain(t);
  expect(answer).not.toContain('Conservo lo que dice');expect(answer.trimEnd()).toBe(answer);
  // Nothing inside the range: say so, still without the fixed paragraph.
  const none=composeAgenda(week,'No hay eventos en ese intervalo.',{results:[{path:'X',snippet:'',excerpt:'',datedLines:['Final: 14/12/2026'],omittedLines:0}],partial:false});
  expect(none).toContain('No encontré referencias fechadas en las notas para ese intervalo.');expect(none).not.toContain('14/12');
  // Notes not consulted: no notes block at all.
  expect(composeAgenda(week,'- Lunes 30/11 · Trabajo',undefined)).toBe('Calendar · del 24/11 al 29/11\n- Lunes 30/11 · Trabajo');
});
it('composes multiple dated lines per note literally, keeps type/date associations and counts bounded omissions',()=>{
  const range=periodToRange({tipo:'sin_periodo'},now,zone)!;
  const datedLines=['Parcial: 20/11/2026','Final: 10/12/2026'];
  const reply=composeAgenda(range,'- Final de Análisis: 11/12/2026',{results:[{path:'Facultad/Fecha Parcial',snippet:datedLines[0]!,excerpt:datedLines.join('\n'),datedLines,omittedLines:0}],partial:false});
  expect(reply).toContain('Nota «Facultad/Fecha Parcial»: «Parcial: 20/11/2026»');
  expect(reply).toContain('Nota «Facultad/Fecha Parcial»: «Final: 10/12/2026»');
  expect(reply).not.toContain('Final: 20/11/2026');
  const bounded=composeAgenda(range,'- Evento '.repeat(200),{results:Array.from({length:10},(_,i)=>({path:`Nota ${i}`,snippet:'',excerpt:'',datedLines:Array.from({length:20},()=>`Parcial: 20/11/2026 ${'x'.repeat(300)}`),omittedLines:5})),partial:true});
  expect(bounded.length).toBeLessThanOrEqual(4000);expect(bounded).toContain('omitida(s) por límite');expect(bounded).toContain('Búsqueda parcial');
});
