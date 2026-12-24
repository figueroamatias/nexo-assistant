/** Time helpers in the user's IANA zone (DST-aware). Storage is always UTC. */
export function safeZone(timezone:string):string {
  try {new Intl.DateTimeFormat('es',{timeZone:timezone});return timezone;} catch {return 'UTC';}
}
/** Local calendar day (YYYY-MM-DD) of an instant. */
export function localDay(at:Date,timezone:string):string {
  return new Intl.DateTimeFormat('en-CA',{timeZone:safeZone(timezone),year:'numeric',month:'2-digit',day:'2-digit'}).format(at);
}
/** UTC instant of a local wall-clock time («2026-12-07» + «09:00») in the zone. */
export function zonedInstant(day:string,time:string,timezone:string):Date {
  const zone=safeZone(timezone);const wall=Date.parse(`${day}T${time}:00Z`);
  if(!Number.isFinite(wall))throw new Error('invalid_local_time');
  let instant=wall;
  for(let i=0;i<4;i++) {
    const p=Object.fromEntries(new Intl.DateTimeFormat('en-CA',{timeZone:zone,year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23'}).formatToParts(instant).map(x=>[x.type,x.value]));
    const delta=wall-Date.parse(`${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}:${p.second}Z`);
    if(!delta)return new Date(instant);instant+=delta;
  }
  return new Date(instant);
}
export function nextDay(day:string):string {return shiftDay(day,1);}
/** The local calendar day n days later (or earlier): «2026-11-01» + 1 → «2026-11-02», independent of DST. */
export function shiftDay(day:string,n:number):string {return new Date(Date.parse(`${day}T12:00:00Z`)+n*86400000).toISOString().slice(0,10);}
/** Next local 10:00 at or after an instant (strictly next day once 10:00 was reached). */
export function nextMorning(at:Date,timezone:string):Date {
  const today=localDay(at,timezone),todayAtTen=zonedInstant(today,'10:00',timezone);
  return at.getTime()<todayAtTen.getTime()?todayAtTen:zonedInstant(nextDay(today),'10:00',timezone);
}
/** Monday after the local week containing day. */
export function nextMonday(day:string):string {
  const weekday=new Date(`${day}T12:00:00Z`).getUTCDay();
  return shiftDay(day,weekday===0?1:8-weekday);
}
/**
 * The instant as the user's wall clock with its UTC offset: 2026-11-20T00:07:44Z in Córdoba is «2026-11-19T21:07:44-03:00».
 * The model gets this instead of UTC, so «en 3 minutos», «hoy» and «mañana» resolve in the user's own day.
 */
export function localIso(at:Date,timezone:string):string {
  const p=Object.fromEntries(new Intl.DateTimeFormat('en-CA',{timeZone:safeZone(timezone),year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23'}).formatToParts(at).map(x=>[x.type,x.value]));
  const wall=`${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}:${p.second}`;
  const offset=Math.round((Date.parse(`${wall}Z`)-Math.floor(at.getTime()/1000)*1000)/60000);
  const abs=Math.abs(offset);
  return `${wall}${offset<0?'-':'+'}${String(Math.floor(abs/60)).padStart(2,'0')}:${String(abs%60).padStart(2,'0')}`;
}
/** «jueves 2026-11-19»: weekday and date of a local day. */
export function dayName(day:string):string {
  return `${new Intl.DateTimeFormat('es-AR',{timeZone:'UTC',weekday:'long'}).format(new Date(`${day}T12:00:00Z`))} ${day}`;
}
/** Local time context for the model: now with the user's offset, and today and tomorrow in the user's zone. */
export function localContext(at:Date,timezone:string):{now:string;today:string;tomorrow:string} {
  const today=localDay(at,timezone);
  return {now:localIso(at,timezone),today:dayName(today),tomorrow:dayName(nextDay(today))};
}
/** «lunes 07/12, 09:00» in the user's zone. */
export function localWhen(at:Date,timezone:string):string {
  const zone=safeZone(timezone);
  const p=Object.fromEntries(new Intl.DateTimeFormat('es-AR',{timeZone:zone,weekday:'long',day:'2-digit',month:'2-digit',hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).formatToParts(at).map(x=>[x.type,x.value]));
  return `${p.weekday} ${p.day}/${p.month}, ${p.hour}:${p.minute}`;
}
/** 7200 → «5 días», 60 → «1 hora», 90 → «1 hora y 30 minutos», 0 → «en el momento». */
export function humanMinutes(total:number):string {
  if(total===0)return 'en el momento';
  const days=Math.floor(total/1440),hours=Math.floor(total%1440/60),mins=total%60;
  const parts=[days?`${days} día${days===1?'':'s'}`:'',hours?`${hours} hora${hours===1?'':'s'}`:'',mins?`${mins} minuto${mins===1?'':'s'}`:''].filter(Boolean);
  return parts.length>1?`${parts.slice(0,-1).join(', ')} y ${parts.at(-1)}`:parts[0]!;
}
export function humanBefore(list:number[]):string {
  if(!list.length)return 'sin avisos';
  return list.map(m=>m===0?'en el momento':`${humanMinutes(m)} antes`).join(', ');
}
