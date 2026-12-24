import { expect,it } from 'vitest';
import { fitQuestion,normalizeNotesLine,plainLinks,startsNewRequest } from '../src/assistant/outbound.js';
import { GeminiNotesAnswerer } from '../src/assistant/gemini.js';

it('markdown links become plain text for WhatsApp, other text is untouched',()=>{
  expect(plainLinks('Hostel A: [Abrir en Gmail](https://mail.google.com/mail/u/0/#all/abc)')).toBe('Hostel A: Abrir en Gmail: https://mail.google.com/mail/u/0/#all/abc');
  expect(plainLinks('[https://x.com/a](https://x.com/a) y [b](https://y.com)')).toBe('https://x.com/a y b: https://y.com');
  expect(plainLinks('Lista [1] (nota) • https://x.com y [sin url](javascript:alert(1))')).toBe('Lista [1] (nota) • https://x.com y [sin url](javascript:alert(1))');
});
it('a request with its own object is a new search; corrections are not',()=>{
  for(const t of ['Mostrame las rutas completas del viaje, separá todo con •','Decime los trenes','¿Qué hostels reservé?','dame los links','Pasame los hostels'])expect(startsNewRequest(t),t).toBe(true);
  for(const t of ['no separaste con •','faltan los de vuelta','no solo los de ida, todos','ponelo en una lista','mostrame de nuevo con viñetas','también los de tren'])expect(startsNewRequest(t),t).toBe(false);
});
it('the notes line keeps only the notes used, at most 3, with «y N más»; unknown falls back to the first 3',()=>{
  const sent=['A/uno','A/dos','A/tres','A/cuatro','A/cinco'];
  expect(normalizeNotesLine('Listo.\nNotas: A/dos; A/uno.md; Otra/inventada',sent)).toBe('Listo.\nNotas: A/dos; A/uno');
  expect(normalizeNotesLine('Listo.\n**Notas:** A/uno; A/dos; A/tres; A/cuatro; A/cinco',sent)).toBe('Listo.\nNotas: A/uno; A/dos; A/tres y 2 más');
  expect(normalizeNotesLine('Listo.\nNotas: las de antes',sent)).toBe('Listo.\nNotas: A/uno; A/dos; A/tres y 2 más');
  expect(normalizeNotesLine('Sin línea de notas',sent)).toBe('Sin línea de notas');
});
it('the follow-up question keeps the new correction whole and the original question',()=>{
  const prior=`Original ${'x'.repeat(590)}\n${Array.from({length:3},(_,i)=>`Corrección del usuario: ${String(i).repeat(350)}`).join('\n')}`;
  const q=fitQuestion(prior,'Z'.repeat(350));
  expect(q.startsWith('Original')).toBe(true);
  expect(q.endsWith(`Corrección del usuario: ${'Z'.repeat(350)}`)).toBe(true);
  expect(q.length).toBeLessThanOrEqual(2200);
});
it('the answerer sends a 2075-character question without cutting the final correction, and tells the model about links and previa',async()=>{
  let sent:{contents:Array<{parts:Array<{text:string}>}>;systemInstruction:{parts:Array<{text:string}>}}|undefined;
  const a=new GeminiNotesAnswerer({apiKey:'k',model:'gemini-test',fetch:async(_u,init)=>{sent=JSON.parse(String(init!.body));return new Response(JSON.stringify({candidates:[{finishReason:'STOP',content:{parts:[{text:'ok'}]}}]}));}});
  const question=`${'a'.repeat(1700)}\nCorrección del usuario: ${'FINAL'.repeat(70)}`;
  await a.answer({question,now:'2026-12-22T10:00:00-03:00',timezone:'America/Argentina/Cordoba',notes:[],omitted:0,partial:false});
  expect(JSON.parse(sent!.contents[0]!.parts[0]!.text).question.endsWith('FINAL')).toBe(true);
  expect(sent!.systemInstruction.parts[0]!.text).toMatch(/WhatsApp no interpreta markdown/);
  expect(sent!.systemInstruction.parts[0]!.text).toMatch(/máximo 3/);
});
import { asksAboutMail } from '../src/assistant/outbound.js';
it('asksAboutMail: questions about the content are true, list requests are false (T-060)',()=>{
  for(const t of ['¿A qué hora salgo de Argentina a Madrid? Mostrame la fecha y el mail de reserva','¿Cuándo sale mi vuelo?','¿Dónde es el examen?','¿Qué día es la entrega?','¿Qué fecha tiene el parcial?','¿Cuánto cuesta la cuota?','¿Cuál es el código de la reserva?','¿Desde cuándo vale el pasaje?','Mostrame la fecha del turno','Decime la hora del vuelo','Pasame el número de reserva','Mostrame el mail de la reserva','dame el horario del examen'])expect(asksAboutMail(t),t).toBe(true);
  for(const t of ['¿Qué mails tengo?','¿Tengo mails nuevos?','Buscá los mails de Juan','Mostrame los correos de la facultad','¿Me llegó algo de Despegar?','Revisá mi correo','mails sin leer','¿Cuántos mails tengo?','¿Cuántos correos nuevos tengo?','Qué mails tengo','¿Qué correos hay?',''])expect(asksAboutMail(t),t).toBe(false);
});
