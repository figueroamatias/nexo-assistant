import type { Interpretation } from '../../src/assistant/contracts.js';

/**
 * Memory corpus (T-042): the phrase the user writes and what Gemini is simulated to answer (a proposal `memoria` riding on
 * a reply, a correction or a draft). The backend validates it and saves only after an explicit request or a «sí».
 * Synthetic names only: never real calendars, IDs, e-mails or phone numbers.
 */
export interface MemoryEntry {text:string;gemini:Interpretation}
const draft=(title:string):Interpretation=>({kind:'draft',draft:{type:'calendar.create',fields:{title,start:'2026-11-25T15:00:00-03:00',end:'2026-11-25T16:00:00-03:00'}}});

export const memoryCorpus:MemoryEntry[]=[
  {text:'Acordate de que los martes a las 19 es Bian',gemini:{kind:'reply',text:'Entendido: los martes a las 19 es Bian.',
    memoria:{tipo:'rutina',de:'los martes',dia:'martes',hora:'19:00',a:'Bian',cita:'los martes a las 19 es Bian'}}},
  {text:'Acordate de que la facu es el calendario Facultad',gemini:{kind:'reply',text:'Entendido: la facu es el calendario Facultad.',
    memoria:{tipo:'alias',de:'la facu',a:'Facultad',destino:'calendar',cita:'la facu es el calendario Facultad'}}},
  {text:'Acordate de que Análisis 3 es la carpeta Facultad/Análisis 3',gemini:{kind:'reply',text:'Entendido.',
    memoria:{tipo:'alias',de:'Análisis 3',a:'Facultad/Análisis 3',destino:'carpeta',cita:'Análisis 3 es la carpeta Facultad/Análisis 3'}}},
  // The quote is not in what the user wrote: invented by the model.
  {text:'Acordate de que la uni es importante',gemini:{kind:'reply',text:'Entendido.',
    memoria:{tipo:'alias',de:'la uni',a:'Facultad',destino:'calendar',cita:'la uni es el calendario Facultad'}}},
  // The destination does not exist.
  {text:'Acordate de que la uni es el calendario Universidad',gemini:{kind:'reply',text:'Entendido.',
    memoria:{tipo:'alias',de:'la uni',a:'Universidad',destino:'calendar',cita:'la uni es el calendario Universidad'}}},
  // Routine without a valid hour.
  {text:'Acordate de que los jueves es Yoga',gemini:{kind:'reply',text:'Entendido.',
    memoria:{tipo:'rutina',de:'los jueves',dia:'jueves',hora:'25:00',a:'Yoga',cita:'los jueves es Yoga'}}},
  // Explicit request the model cannot turn into a nickname or routine.
  {text:'Acordate de que el cielo es azul',gemini:{kind:'reply',text:'Está bien, el cielo es azul.'}},
  // A correction of a pending draft that reveals a nickname.
  {text:'Agendá Prueba Nexo mañana de 15 a 16',gemini:draft('Prueba Nexo')},
  {text:'no, en la facu',gemini:{kind:'correct',fields:{title:'Prueba Nexo (facu)'},
    memoria:{tipo:'alias',de:'la facu',a:'Facultad',destino:'calendar',cita:'en la facu'}}},
  // A correction that is a new draft instead of «correct».
  {text:'mejor en la facu, mañana de 16 a 17',gemini:{kind:'draft',draft:{type:'calendar.create',fields:{title:'Prueba Nexo',start:'2026-11-25T16:00:00-03:00',end:'2026-11-25T17:00:00-03:00'}},
    memoria:{tipo:'alias',de:'la facu',a:'Facultad',destino:'calendar',cita:'en la facu'}}},
  // A correction of an answer (no draft).
  {text:'no, la facu es mi calendario Facultad',gemini:{kind:'reply',text:'Perdón, entendí mal.',
    memoria:{tipo:'alias',de:'la facu',a:'Facultad',destino:'calendar',cita:'la facu es mi calendario Facultad'}}},
  // The quote is invented in a correction.
  {text:'no, en la otra',gemini:{kind:'correct',fields:{title:'Prueba Nexo (otra)'},
    memoria:{tipo:'alias',de:'la otra',a:'Familia',destino:'calendar',cita:'la otra es el calendario Familia'}}},
  {text:'Agendá lo de Bian este martes',gemini:{kind:'draft',draft:{type:'calendar.create',fields:{title:'Bian',start:'2026-12-01T19:00:00-03:00',end:'2026-12-01T20:00:00-03:00'}}}},
];
