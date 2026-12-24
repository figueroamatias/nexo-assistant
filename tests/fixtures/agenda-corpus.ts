import type { AgendaKind,AgendaPeriod,Interpretation } from '../../src/assistant/contracts.js';

/**
 * Agenda corpus (T-041). Each entry fixes (1) the phrase the user writes, (2) what Gemini is simulated to answer for it and
 * (3) the end result the backend must produce: route, local range, validated kinds and sources consulted.
 * Ranges are Córdoba (UTC-3): local midnight is 03:00Z. «now» defaults to Tuesday 2026-11-24 12:00 local.
 * To add a phrase: copy a similar entry, set `gemini` to what the model should return, and run
 * `npx vitest run tests/agenda-interpretation.test.ts`. Never put real events, IDs, e-mails or phone numbers here.
 */
export const TUE='2026-11-24T15:00:00.000Z';
export const MON='2026-11-23T15:00:00.000Z';
/** Sunday 2026-11-22 23:53 local (live bug of 22/11). */
export const SUN_LATE='2026-11-23T02:53:00.000Z';

export type Expected=
  /** Calendar queried with this range; notes consulted or not; kinds validated for the title filter. */
  | {route:'agenda';start:string;end:string;label:string;kinds?:AgendaKind[];notes:boolean;notesQuery?:string;contains?:string[]}
  /** Deterministic «Entendí que…» (or the cap offer): no Calendar, no notes, and the proposal is stored for the «sí». */
  | {route:'ask';question:string}
  /** The period lacks what its type needs: the generic interval question. */
  | {route:'interval'}
  | {route:'reply';text:string}
  | {route:'draft';preview:string}
  | {route:'gmail'};
export interface CorpusEntry {id:string;text:string;now?:string;gemini:Interpretation;expect:Expected;/** Old test(s) this entry replaces or keeps. */replaces?:string}

const agenda=(periodo:AgendaPeriod,tipos:Array<[AgendaKind,string]>=[],destino:'calendar'|'notas'|'ambos'='calendar',certeza:'alta'|'baja'='alta'):Interpretation=>
  ({kind:'agenda',periodo,tipos:tipos.map(([tipo,cita])=>({tipo,cita})),destino,certeza});
const reply=(text:string):Interpretation=>({kind:'reply',text});
const range=(start:string,end:string,label:string,more:{kinds?:AgendaKind[];notes?:boolean;notesQuery?:string;contains?:string[]}={}):Expected=>
  ({route:'agenda',start,end,label,notes:more.notes??false,kinds:more.kinds??[],...(more.notesQuery!==undefined?{notesQuery:more.notesQuery}:{}),...(more.contains?{contains:more.contains}:{})});
// Ranges used by several entries.
const monWeek=range('2026-11-23T03:00:00.000Z','2026-11-30T03:00:00.000Z','del 23/11 al 29/11');
const novDec='2026-11-01T03:00:00.000Z',jan1='2027-01-01T03:00:00.000Z';

export const corpus:CorpusEntry[]=[
  // ---- agenda-sources.test.ts: finales, everyday agenda, natural deadline questions
  {id:'C01',text:'decime los finales de análisis 3 dentro de noviembre y diciembre',now:MON,gemini:agenda({tipo:'meses',meses:[11,12]},[['final','finales']]),
    expect:range(novDec,jan1,'del 1/11 al 31/12',{kinds:['final'],notes:true,notesQuery:'analisis 3'}),replaces:'agenda-sources: real regression finales'},
  {id:'C02',text:'¿qué tengo?',now:MON,gemini:agenda({tipo:'sin_periodo'}),
    expect:range('2026-11-23T03:00:00.000Z','2026-12-23T03:00:00.000Z','del 23/11 al 22/12',{contains:['sin rango indicado: próximos 30 días']}),replaces:'agenda-sources: everyday agenda Calendar only'},
  {id:'C03',text:'¿Cuáles son las fechas de entrega?',now:MON,gemini:agenda({tipo:'sin_periodo'},[['entrega','entrega']]),
    expect:range('2026-11-23T03:00:00.000Z','2026-12-23T03:00:00.000Z','del 23/11 al 22/12'),replaces:'agenda-sources: natural deadline questions (singular «entrega» without a subject is discarded)'},
  {id:'C04',text:'mostrame agenda',now:MON,gemini:agenda({tipo:'sin_periodo'}),expect:range('2026-11-23T03:00:00.000Z','2026-12-23T03:00:00.000Z','del 23/11 al 22/12'),replaces:'agenda-sources: natural deadline questions'},
  {id:'C05',text:'revisá el calendario de mañana',now:MON,gemini:agenda({tipo:'mañana'}),expect:range('2026-11-24T03:00:00.000Z','2026-11-25T03:00:00.000Z','el 24/11'),replaces:'agenda-sources: natural deadline questions'},
  {id:'C06',text:'¿qué plazos tengo?',now:MON,gemini:agenda({tipo:'sin_periodo'}),expect:range('2026-11-23T03:00:00.000Z','2026-12-23T03:00:00.000Z','del 23/11 al 22/12'),replaces:'agenda-sources: natural deadline questions'},
  {id:'C07',text:'Necesito saber el día de mi entrega',now:MON,gemini:agenda({tipo:'sin_periodo'},[['entrega','entrega']]),
    expect:range('2026-11-23T03:00:00.000Z','2026-12-23T03:00:00.000Z','del 23/11 al 22/12'),replaces:'agenda-sources: natural deadline questions; calendar.get joins both sources'},
  // ---- agenda-sources.test.ts: «esta semana» (live T-035 2026-11-24)
  {id:'C08',text:'¿y esta semana cuáles tengo?',now:MON,gemini:agenda({tipo:'esta_semana'}),expect:monWeek,replaces:'agenda-sources: «¿y esta semana…?» and variants; follow-up does not inherit the kind'},
  {id:'C09',text:'qué tengo esta semana',now:MON,gemini:agenda({tipo:'esta_semana'}),expect:monWeek,replaces:'agenda-sources: week variants'},
  {id:'C10',text:'esta semana qué tengo',now:MON,gemini:agenda({tipo:'esta_semana'}),expect:monWeek,replaces:'agenda-sources: week variants'},
  {id:'C11',text:'cuáles tengo esta semana',now:MON,gemini:agenda({tipo:'esta_semana'}),expect:monWeek,replaces:'agenda-sources: week variants'},
  {id:'C12',text:'¿Y esta semana?',now:MON,gemini:agenda({tipo:'esta_semana'}),expect:monWeek,replaces:'agenda-sources: week variants'},
  {id:'C13',text:'¿qué tengo esta semana?',now:MON,gemini:agenda({tipo:'esta_semana'}),expect:monWeek,replaces:'agenda-sources: a request without a kind keeps every event'},
  {id:'C14',text:'¿qué finales tengo?',now:MON,gemini:agenda({tipo:'sin_periodo'},[['final','finales']]),
    expect:range('2026-11-23T03:00:00.000Z','2026-12-23T03:00:00.000Z','del 23/11 al 22/12',{kinds:['final'],notes:true,notesQuery:''}),replaces:'agenda-sources: follow-up kind (first turn); Calendar failure does not hide notes'},
  {id:'C15',text:'¿y el mes que viene?',now:MON,gemini:agenda({tipo:'mes_que_viene'}),expect:range('2026-12-01T03:00:00.000Z',jan1,'del 1/12 al 31/12'),replaces:'agenda-sources: «y …» names a month'},
  {id:'C16',text:'y los próximos 10 días?',now:MON,gemini:agenda({tipo:'proximos_dias',n:10}),expect:range('2026-11-23T03:00:00.000Z','2026-12-03T03:00:00.000Z','del 23/11 al 2/12'),replaces:'agenda-sources: «y …» names a range'},
  {id:'C17',text:'mostrá los eventos de esta semana',now:MON,gemini:agenda({tipo:'esta_semana'}),expect:monWeek,replaces:'agenda-sources: generic calendar.list also uses the range the user wrote'},
  {id:'C18',text:'mostrá los eventos',now:MON,gemini:agenda({tipo:'sin_periodo'}),expect:range('2026-11-23T03:00:00.000Z','2026-12-23T03:00:00.000Z','del 23/11 al 22/12'),replaces:'agenda-sources: generic calendar.list without a range (the model bounds no longer drive it)'},
  {id:'C19',text:'¿Y mis compromisos?',now:MON,gemini:agenda({tipo:'sin_periodo'},[],'calendar','baja'),
    expect:{route:'ask',question:'Entendí que querés ver la agenda de los próximos 30 días (del 23/11 al 22/12), ¿es así?'},replaces:'agenda-sources: validated agenda.search without a lexical trigger (now asks; the legacy shape is LEG-1)'},
  {id:'C20',text:'mostrame agenda del 20 de noviembre al 5 de diciembre',now:MON,gemini:agenda({tipo:'fechas',desde:'2026-11-20',hasta:'2026-12-05'}),
    expect:range('2026-11-20T03:00:00.000Z','2026-12-06T03:00:00.000Z','del 20/11 al 5/12'),replaces:'agenda-sources: preserves both explicit days across named months'},
  {id:'C21',text:'¿cuándo es el parcial de análisis 3?',now:MON,gemini:agenda({tipo:'sin_periodo'},[['parcial','parcial']]),
    expect:range('2026-11-23T03:00:00.000Z','2026-12-23T03:00:00.000Z','del 23/11 al 22/12',{kinds:['parcial'],notes:true,notesQuery:'analisis 3'}),replaces:'agenda-sources: real Calendar adapter permission/empty; Calendar failure does not hide notes'},
  {id:'C22',text:'decime los finales de análisis 3 del 20 de noviembre al 5 de diciembre',now:MON,gemini:agenda({tipo:'fechas',desde:'2026-11-20',hasta:'2026-12-05'},[['final','finales']]),
    expect:range('2026-11-20T03:00:00.000Z','2026-12-06T03:00:00.000Z','del 20/11 al 5/12',{kinds:['final'],notes:true,notesQuery:'analisis 3'}),replaces:'agenda-sources: finales only Calendar finales, notes final visible'},
  {id:'C23',text:'decime los finales que tenemos en noviembre y diciembre',now:MON,gemini:agenda({tipo:'meses',meses:[11,12]},[['final','finales']]),
    expect:range(novDec,jan1,'del 1/11 al 31/12',{kinds:['final'],notes:true,notesQuery:''}),replaces:'agenda-sources: live 1+2+3 finales whole months; calendar-multi: unreadable-calendar warning'},
  {id:'C24',text:'mostrame mi agenda de noviembre',now:MON,gemini:agenda({tipo:'meses',meses:[11]}),expect:range(novDec,'2026-12-01T03:00:00.000Z','del 1/11 al 30/11'),replaces:'agenda-sources: a request without a kind keeps every event'},
  {id:'C25',text:'¿qué parciales tengo mañana?',now:MON,gemini:agenda({tipo:'mañana'},[['parcial','parciales']]),
    expect:range('2026-11-24T03:00:00.000Z','2026-11-25T03:00:00.000Z','el 24/11',{kinds:['parcial'],notes:true,notesQuery:''}),replaces:'agenda-sources: empty and partial sources'},
  {id:'C26',text:'¿qué parciales tengo hoy?',now:MON,gemini:agenda({tipo:'hoy'},[['parcial','parciales']]),
    expect:range('2026-11-23T03:00:00.000Z','2026-11-24T03:00:00.000Z','el 23/11',{kinds:['parcial'],notes:true,notesQuery:''}),replaces:'agenda-sources: partial note search is explicit'},
  {id:'C27',text:'¿qué tengo el viernes?',now:MON,gemini:agenda({tipo:'fechas'}),expect:{route:'interval'},replaces:'agenda-sources: invalid or ambiguous range asks (period without dates)'},
  {id:'C28',text:'qué tengo mañana',now:MON,gemini:agenda({tipo:'mañana'}),expect:range('2026-11-24T03:00:00.000Z','2026-11-25T03:00:00.000Z','el 24/11'),replaces:'agenda-sources: agendaRange mañana (unit)'},
  {id:'C29',text:'qué tengo en la agenda',now:MON,gemini:agenda({tipo:'sin_periodo'}),expect:range('2026-11-23T03:00:00.000Z','2026-12-23T03:00:00.000Z','del 23/11 al 22/12'),replaces:'agenda-sources: a text without a range (unit)'},
  {id:'C30',text:'agenda de noviembre a abril',now:MON,gemini:agenda({tipo:'meses',meses:[11,12,1,2,3,4]}),
    expect:{route:'ask',question:'Puedo buscar hasta 3 meses por vez (92 días). ¿Te muestro del 1/11 al 31/1? Decime «sí» o un intervalo más corto.'},replaces:'agenda-sources: overlong range (92 days) with the offer of the maximum'},
  // ---- written dates that do not exist or do not match: the code lowers certainty and asks
  {id:'C31',text:'qué tengo el 31 de febrero',now:MON,gemini:agenda({tipo:'fechas',desde:'2026-03-03'}),
    expect:{route:'ask',question:'Entendí que querés ver la agenda: el 3/3, ¿es así?'},replaces:'agenda-sources: impossible written date asks again'},
  {id:'C32',text:'mostrame la agenda del 31/02',now:MON,gemini:agenda({tipo:'fechas',desde:'2026-03-03'}),
    expect:{route:'ask',question:'Entendí que querés ver la agenda: el 3/3, ¿es así?'},replaces:'agenda-sources: impossible written date asks again'},
  {id:'C33',text:'del 31 de noviembre al 5 de diciembre',now:MON,gemini:agenda({tipo:'fechas',desde:'2026-11-30',hasta:'2026-12-05'}),
    expect:{route:'ask',question:'Entendí que querés ver la agenda: del 30/11 al 5/12, ¿es así?'},replaces:'agenda-sources: «31 de noviembre» does not exist'},
  {id:'C34',text:'31 de febrero',now:MON,gemini:agenda({tipo:'fechas',desde:'2026-03-03'}),
    expect:{route:'ask',question:'Entendí que querés ver la agenda: el 3/3, ¿es así?'},replaces:'T-041 criterion: «31 de febrero» asks'},
  {id:'C35',text:'qué finales tengo de diciembre a noviembre',now:MON,gemini:agenda({tipo:'meses',meses:[11,12]},[['final','finales']],'calendar','baja'),
    expect:{route:'ask',question:'Entendí que querés ver la agenda de noviembre y diciembre (del 1/11 al 31/12), ¿es así?'},replaces:'agenda-sources: inverted months ask'},
  {id:'C36',text:'del 20/11 al 5/12',gemini:agenda({tipo:'fechas',desde:'2026-11-20',hasta:'2026-12-05'}),expect:range('2026-11-20T03:00:00.000Z','2026-12-06T03:00:00.000Z','del 20/11 al 5/12'),replaces:'T-041 criterion: «del 20/11 al 5/12»'},
  {id:'C37',text:'mostrame lo del 10 de diciembre',gemini:agenda({tipo:'fechas',desde:'2026-12-10',hasta:'2026-12-10'}),expect:range('2026-12-10T03:00:00.000Z','2026-12-11T03:00:00.000Z','el 10/12'),replaces:'T-041: one written date that matches'},
  {id:'C38',text:'qué tengo el 5/12 y el 10/12',gemini:agenda({tipo:'esta_semana'}),
    expect:{route:'ask',question:'Entendí que querés ver la agenda de esta semana (del 24/11 al 29/11), ¿es así?'},replaces:'T-041: written dates but the period is not those dates'},
  // ---- «al final del mes» and the kind rule
  {id:'C39',text:'qué tengo al final del mes',gemini:agenda({tipo:'hasta_fin_de_mes'},[['final','final']]),expect:range('2026-11-24T03:00:00.000Z','2026-12-01T03:00:00.000Z','del 24/11 al 30/11',{kinds:[]}),
    replaces:'calendar-find: «al final del mes» lists the whole agenda; agenda-sources: agendaKinds «al final del mes»'},
  {id:'C40',text:'qué tengo hacia el final del mes',gemini:agenda({tipo:'hasta_fin_de_mes'},[],'calendar','baja'),
    expect:{route:'ask',question:'Entendí que querés ver la agenda hasta fin de mes (del 24/11 al 30/11), ¿es así?'},replaces:'T-041 live test 4: «al final del mes» with doubt asks, «sí» runs it'},
  {id:'C41',text:'decime todo hasta el final de diciembre',now:SUN_LATE,gemini:agenda({tipo:'fechas',desde:'2026-11-22',hasta:'2026-12-31'},[['final','final']]),
    expect:range('2026-11-22T03:00:00.000Z',jan1,'del 22/11 al 31/12',{kinds:[]}),replaces:'calendar-find: «hasta el final de diciembre» lists the whole agenda'},
  {id:'C42',text:'qué tengo para el parcial y hasta el final del año',now:SUN_LATE,gemini:agenda({tipo:'fechas',desde:'2026-11-22',hasta:'2026-12-31'},[['parcial','parcial']]),
    expect:range('2026-11-22T03:00:00.000Z',jan1,'del 22/11 al 31/12',{kinds:[]}),replaces:'calendar-find: singular «parcial» without a subject does not filter'},
  {id:'C43',text:'decime los finales que tenemos dentro de noviembre y diciembre',now:SUN_LATE,gemini:agenda({tipo:'meses',meses:[11,12]},[['final','finales']]),
    expect:range(novDec,jan1,'del 1/11 al 31/12',{kinds:['final'],notes:true,notesQuery:''}),replaces:'calendar-find: the exact live phrase of 22/11 lists only the Calendar finales'},
  {id:'C44',text:'cuándo es el final de Análisis 3',gemini:agenda({tipo:'sin_periodo'},[['final','el final de Análisis']]),
    expect:range('2026-11-24T03:00:00.000Z','2026-12-24T03:00:00.000Z','del 24/11 al 23/12',{kinds:['final'],notes:true,notesQuery:'analisis 3'}),replaces:'agendaKinds: «el final de Análisis» filters final'},
  {id:'C45',text:'finales de noviembre y diciembre',gemini:agenda({tipo:'meses',meses:[11,12]},[['final','finales']]),
    expect:range(novDec,jan1,'del 1/11 al 31/12',{kinds:['final'],notes:true,notesQuery:''}),replaces:'T-041 live test 3 and criterion «finales de noviembre y diciembre»'},
  {id:'C46',text:'la semana que viene',gemini:agenda({tipo:'semana_que_viene'},[['final','finales']]),
    expect:range('2026-11-30T03:00:00.000Z','2026-12-07T03:00:00.000Z','del 30/11 al 6/12',{kinds:[]}),replaces:'T-041 criterion: a kind whose quote is not in the text is discarded'},
  {id:'C47',text:'¿y la semana que viene cuáles tengo?',gemini:agenda({tipo:'semana_que_viene'}),expect:range('2026-11-30T03:00:00.000Z','2026-12-07T03:00:00.000Z','del 30/11 al 6/12'),replaces:'T-041 live test 2'},
  {id:'C48',text:'próximos 5 días',gemini:agenda({tipo:'proximos_dias',n:5}),expect:range('2026-11-24T03:00:00.000Z','2026-11-29T03:00:00.000Z','del 24/11 al 28/11'),replaces:'T-041 criterion: próximos 5 días'},
  {id:'C49',text:'próximos 3 días',gemini:agenda({tipo:'proximos_dias',n:3}),expect:range('2026-11-24T03:00:00.000Z','2026-11-27T03:00:00.000Z','del 24/11 al 26/11'),replaces:'T-041 live test 6'},
  {id:'C50',text:'qué entregas tengo este mes',gemini:agenda({tipo:'este_mes'},[['entrega','entregas']]),expect:range(novDec,'2026-12-01T03:00:00.000Z','del 1/11 al 30/11',{kinds:['entrega']}),replaces:'T-041: «entrega» is a validated kind (no notes)'},
  {id:'C51',text:'qué cursadas tengo esta semana',gemini:agenda({tipo:'esta_semana'},[['cursada','cursadas']]),expect:range('2026-11-24T03:00:00.000Z','2026-11-30T03:00:00.000Z','del 24/11 al 29/11',{kinds:['cursada']}),replaces:'T-041: «cursada» is a validated kind (no notes)'},
  {id:'C52',text:'qué tengo en mis notas esta semana',gemini:agenda({tipo:'esta_semana'},[],'ambos'),expect:range('2026-11-24T03:00:00.000Z','2026-11-30T03:00:00.000Z','del 24/11 al 29/11',{notes:true,notesQuery:''}),replaces:'T-041: destino ambos with «notas» in the text'},
  {id:'C53',text:'qué tengo esta semana y qué dicen mis apuntes',gemini:agenda({tipo:'esta_semana'},[],'ambos'),expect:range('2026-11-24T03:00:00.000Z','2026-11-30T03:00:00.000Z','del 24/11 al 29/11'),replaces:'T-041: destino ambos without the word «notas» does not consult notes'},
  {id:'C54',text:'buscá en mis notas las fechas de esta semana',gemini:agenda({tipo:'esta_semana'},[],'notas'),expect:range('2026-11-24T03:00:00.000Z','2026-11-30T03:00:00.000Z','del 24/11 al 29/11',{notes:true,notesQuery:''}),replaces:'T-041: destino notas keeps Calendar and adds notes'},
  {id:'C55',text:'parciales y exámenes de diciembre',gemini:agenda({tipo:'meses',meses:[12]},[['parcial','parciales'],['examen','exámenes']]),
    expect:range('2026-12-01T03:00:00.000Z',jan1,'del 1/12 al 31/12',{kinds:['parcial','examen'],notes:true,notesQuery:''}),replaces:'agenda-sources: agendaKinds plurals and «examen»'},
  {id:'C56',text:'¿qué parciales tengo el 20 de noviembre?',gemini:agenda({tipo:'fechas',desde:'2026-11-20',hasta:'2026-11-20'},[['parcial','parciales']]),
    expect:range('2026-11-20T03:00:00.000Z','2026-11-21T03:00:00.000Z','el 20/11',{kinds:['parcial'],notes:true,notesQuery:''}),replaces:'stage7-notes: a date found in a note using other date formats'},
  {id:'C57',text:'¿y esta semana?',now:MON,gemini:agenda({tipo:'esta_semana'}),expect:monWeek,replaces:'agenda-sources: «y …» names a week (lowercase variant)'},
  // ---- other routes: they must never reach Calendar or notes
  {id:'C60',text:'¿y el mail de Juan?',gemini:{kind:'query',query:{type:'gmail.search',fields:{account:'personal',q:'Juan'}}},expect:{route:'gmail'},replaces:'agenda-sources: «y el mail de Juan» never reaches Calendar'},
  {id:'C61',text:'y el correo de la facultad?',gemini:{kind:'query',query:{type:'gmail.search',fields:{account:'university',q:'facultad'}}},expect:{route:'gmail'},replaces:'agenda-sources: «y …» that names no period is not agenda'},
  {id:'C62',text:'¿y vos cómo estás?',gemini:reply('Bien, gracias. ¿En qué te ayudo?'),expect:{route:'reply',text:'Bien, gracias. ¿En qué te ayudo?'},replaces:'agenda-sources: «y …» that names no period is not agenda'},
  {id:'C63',text:'y eso?',gemini:reply('No sé a qué te referís. ¿Me lo repetís?'),expect:{route:'reply',text:'No sé a qué te referís. ¿Me lo repetís?'},replaces:'agenda-sources: «y …» that names no period is not agenda'},
  {id:'C64',text:'qué tengo que estudiar esta semana',gemini:reply('Decime la materia y lo busco en tus notas.'),expect:{route:'reply',text:'Decime la materia y lo busco en tus notas.'},replaces:'agenda-sources: «qué tengo que estudiar» is not agenda'},
  {id:'C65',text:'recordame esta semana pagar la luz',gemini:{kind:'draft',draft:{type:'reminder.create',fields:{title:'Pagar la luz',due:'2026-11-27',hasTime:'false'}}},expect:{route:'draft',preview:'programar un recordatorio por WhatsApp'},replaces:'agenda-sources: «recordame…» is a reminder'},
  {id:'C66',text:'agendá el parcial el 3/12',gemini:{kind:'draft',draft:{type:'calendar.create',fields:{title:'Parcial',start:'2026-12-03T10:00:00-03:00',end:'2026-12-03T11:00:00-03:00'}}},expect:{route:'draft',preview:'crear un evento en Google Calendar'},replaces:'T-041 criterion: agendá el parcial el 3/12 is a draft, not a read'},
  {id:'C67',text:'agendá el examen mañana',gemini:{kind:'draft',draft:{type:'calendar.create',fields:{title:'Examen',start:'2026-11-25T10:00:00-03:00',end:'2026-11-25T11:00:00-03:00'}}},expect:{route:'draft',preview:'crear un evento en Google Calendar'},replaces:'agenda-sources: «agendá el examen mañana» is a write'},
  {id:'C68',text:'por favor agendá los parciales mañana',gemini:{kind:'draft',draft:{type:'calendar.create',fields:{title:'Parciales',start:'2026-11-25T10:00:00-03:00',end:'2026-11-25T11:00:00-03:00'}}},expect:{route:'draft',preview:'crear un evento en Google Calendar'},replaces:'agenda-sources: «agendá los parciales mañana» is a write'},
  {id:'C69',text:'agendá un parcial el 25/11',gemini:{kind:'draft',draft:{type:'calendar.create',fields:{title:'Parcial',start:'2026-11-25T10:00:00-03:00',end:'2026-11-25T11:00:00-03:00'}}},expect:{route:'draft',preview:'crear un evento en Google Calendar'},replaces:'agenda-sources: dated writes retain their path'},
  {id:'C70',text:'qué es un examen final',gemini:reply('Un examen final evalúa lo aprendido en toda la materia.'),expect:{route:'reply',text:'Un examen final evalúa lo aprendido en toda la materia.'},replaces:'T-041 criterion: «qué es un examen final» is a reply'},
  {id:'C71',text:'¿Qué es un examen?',gemini:reply('Un examen evalúa conocimientos.'),expect:{route:'reply',text:'Un examen evalúa conocimientos.'},replaces:'agenda-sources: conceptual questions keep their path'},
  {id:'C72',text:'¿Qué es un examen parcial?',gemini:reply('Un examen parcial evalúa una parte de la materia.'),expect:{route:'reply',text:'Un examen parcial evalúa una parte de la materia.'},replaces:'agenda-sources: «qué es un examen parcial» is not agenda (unit)'},
  {id:'C73',text:'¿Cómo formatear fechas?',gemini:reply('Respuesta sin proveedores.'),expect:{route:'reply',text:'Respuesta sin proveedores.'},replaces:'agenda-sources: technical dates do not force either provider'},
  {id:'C74',text:'¿Qué es un calendario?',gemini:reply('Respuesta sin proveedores.'),expect:{route:'reply',text:'Respuesta sin proveedores.'},replaces:'agenda-sources: conceptual questions do not force either provider'},
  {id:'C75',text:'¿Qué agenda me recomendás comprar?',gemini:reply('Respuesta sin proveedores.'),expect:{route:'reply',text:'Respuesta sin proveedores.'},replaces:'agenda-sources: shopping questions do not force either provider'},
  {id:'C76',text:'¿Qué fecha es hoy?',gemini:reply('Respuesta sin proveedores.'),expect:{route:'reply',text:'Respuesta sin proveedores.'},replaces:'agenda-sources: «qué fecha es hoy» does not force either provider'},
];
