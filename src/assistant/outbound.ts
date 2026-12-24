// Deterministic helpers for WhatsApp output and notes follow-ups (T-058). No I/O.

/** WhatsApp does not render markdown links: `[texto](url)` becomes `texto: url` (or only the URL when the text adds nothing). */
export function plainLinks(text:string):string {
  return text.replace(/\[([^\]\n]{1,200})\]\((https?:\/\/[^\s)]{1,2000})\)/g,(_m,label:string,url:string)=>{
    const l=label.trim();
    return !l||l===url||l.replace(/^https?:\/\//,'')===url.replace(/^https?:\/\//,'')?url:`${l}: ${url}`;
  });
}

const requestStart=/^(?:(?:y|pero|bueno|ahora|entonces|che|nexo|por favor|porfa|y ahora)\s+)*(?:mostra(?:me|nos)?|decime|decinos|pasa(?:me)?|dame|dar(?:me)?|busca(?:me)?|lista(?:me)?|listar|fijate|revisa|mira|conta(?:me)?|cual(?:es)?|que|quien(?:es)?|donde|cuando|cuanto(?:s|a|as)?|como|hay|tengo|necesito|quiero|armame|haceme|resumi(?:me)?)\b/;
const redo=/\b(?:de nuevo|otra vez|volve a|segui|repeti|rehaci|rehace|corregi|corrige)\b/;
/**
 * A message that opens with a request («mostrame las rutas…», «qué hostels…») names its own object: it is a new search,
 * not a correction of the previous answer. Corrections («no separaste con •», «faltan los de vuelta») do not open like that.
 */
export function startsNewRequest(text:string):boolean {
  const t=text.trim().toLocaleLowerCase('es').normalize('NFD').replace(/\p{M}/gu,'').replace(/^[¿¡\s]+/,'');
  return requestStart.test(t)&&!redo.test(t);
}

/** Question for the answerer: the earlier question keeps its head (original) and its tail (latest corrections); the new correction is always whole. */
export function fitQuestion(prior:string,correction:string,max=2100):string {
  const tail=`\nCorrección del usuario: ${correction.slice(0,350)}`;
  const room=Math.max(200,max-tail.length);
  if(prior.length<=room)return prior+tail;
  const head=Math.min(500,Math.floor(room/3));
  return `${prior.slice(0,head)}\n…${prior.slice(prior.length-(room-head-2))}${tail}`;
}

/**
 * The «Notas:» line is rebuilt from the paths the answerer actually named (only notes it was given), at most `max`,
 * plus «y N más». If it named none we can recognise, the first `max` notes in search order are shown.
 */
export function normalizeNotesLine(answer:string,sent:readonly string[],max=3):string {
  const lines=answer.split('\n');
  let at=-1;
  for(let i=lines.length-1;i>=0;i--)if(/^\s*[*_]*notas[*_]*\s*:/i.test(lines[i]!)){at=i;break;}
  if(at<0)return answer;
  const clean=(s:string)=>s.replace(/[*_`[\]]/g,'').replace(/\.md$/i,'').trim();
  const known=new Map(sent.map(p=>[clean(p).toLocaleLowerCase('es'),p]));
  const named=lines[at]!.replace(/^\s*[*_]*notas[*_]*\s*:[*_]*/i,'').split(/;|\s·\s/).map(p=>known.get(clean(p).toLocaleLowerCase('es'))).filter((p):p is string=>!!p);
  const used=[...new Set(named)];
  const shown=(used.length?used:sent).slice(0,max);
  const more=(used.length?used:sent).length-shown.length;
  if(!shown.length){lines.splice(at,1);return lines.join('\n').trimEnd();}
  lines[at]=`Notas: ${shown.join('; ')}${more>0?` y ${more} más`:''}`;
  return lines.join('\n');
}

const strip=(s:string)=>s.trim().toLocaleLowerCase('es').normalize('NFD').replace(/\p{M}/gu,'').replace(/[¿?¡!]/g,' ').replace(/\s+/g,' ').trim();
const mailThing='(?:fecha|hora|horario|codigo|numero|reserva)s?';
const askWords=[
  /\ba que hora\b/,/\bcuando\b/,/\bdonde\b/,/\bque (?:dia|fecha|hora)\b/,/\bcuanto(?:s|a|as)?\b/,/\bcual(?:es)? (?:es|era|fue|son)\b/,/\b(?:desde|hasta) cuando\b/,
  new RegExp(`\\b(?:mostra(?:me)?|decime|pasa(?:me)?|dame)\\b.{0,40}\\b(?:la|el|las|los)\\s+${mailThing}\\b`),
  new RegExp(`\\b(?:mostra(?:me)?|decime|pasa(?:me)?|dame)\\b.{0,40}\\bel\\s+(?:mail|correo)\\s+de\\s+\\S+`),
];
/** Deterministic (T-060): a question about the content of mail («¿a qué hora…?», «mostrame la fecha…») versus a request for a list. */
export function asksAboutMail(text:string):boolean {
  const t=strip(text);
  if(!t)return false;
  // «¿cuántos mails tengo?» / «qué mails tengo» ask for a count or a list, not about the content.
  if(/\b(?:cuantos|cuantas)\s+(?:mails?|correos?|emails?)\b/.test(t)||/\bque\s+(?:mails?|correos?|emails?)\s+(?:tengo|hay|me llegaron|llegaron)\b/.test(t))return false;
  return askWords.some(r=>r.test(t));
}

/** Deterministic (T-061): a question about a trip (flights, stay, train). The code decides, never Gemini. */
export function travelQuestion(text:string):boolean {
  const t=strip(text);
  return /\b(?:vuelos?|volar|vuelo|salgo|sale el vuelo|llego|llegamos|aterrizo|aterriza|avion|aeropuerto|embarque|pasajes?|reservas?|viaje|viajo|hotel|hostel|hostal|alojamiento|tren|trenes)\b/.test(t);
}
const queryOperator=/\b(?:from|to|subject|in|is|label|category|has|newer_than|older_than|after|before|cc|bcc|deliveredto|list|filename|larger|smaller):\S*/gi;
const travelGeneric=new Set(('que cual cuales cuando donde como cuanto cuanta quien para por con sin del las los una uno unos unas mis tus sus mio mia este esta ese esa eso estoy estas esta estamos tengo tenemos tiene hay son era fue ser sera '
  +'hora horas fecha fechas dia dias mail mails correo correos email emails reserva reservas reservado vuelo vuelos pasaje pasajes viaje viajes viajo viajar volar salgo sale salen salir salida salidas llego llegamos llega llegada llegar aterrizo aterriza avion aeropuerto embarque '
  +'hotel hostel hostal alojamiento tren trenes mostrame mostra decime dime pasame dame buscame busca fijate quiero quisiera favor proximo proxima ultimo ultima siguiente numero codigo puerta terminal asiento desde hasta entre sobre mas menos muy tambien ahora hoy manana ayer luego despues antes cuando'
  ).split(/\s+/));
const notesStop=new Set(['nota','notas','tengo','tiene','como','cual','cuales']);
export type TravelTopic='vuelos'|'alojamiento'|'trenes';
export interface TravelNoteSearch {topic:TravelTopic;places:string[];query:string}
/**
 * Search plan for the notes of a trip question (T-063): the topic noun plus the places named in the user's own message (then Gmail's q
 * without operators). Generic words (questions, travel verbs, «reserva», «mail»...) are never places. At most 6 places and 5 words.
 */
export function travelNoteSearch(text:string,gmailQ:string):TravelNoteSearch {
  const t=strip(text);
  const topic:TravelTopic=/\b(?:hotel|hostel|hostal|alojamiento)\b/.test(t)?'alojamiento':/\b(?:tren|trenes)\b/.test(t)?'trenes':'vuelos';
  const fromQ=String(gmailQ??'').replace(queryOperator,' ').replace(/["'()]/g,' ');
  const places:string[]=[];
  for(const raw of `${text} ${fromQ}`.split(/[^\p{L}\p{N}]+/u)) {
    const w=strip(raw);
    if(w.length<3||/^\d+$/.test(w)||travelGeneric.has(w)||notesStop.has(w)||/^(?:or|and|not)$/.test(w)||places.includes(w))continue;
    places.push(w);if(places.length===6)break;
  }
  return {topic,places,query:[topic,...places].slice(0,5).join(' ')};
}
