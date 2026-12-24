/**
 * Extra calendars Nexo reads, besides the primary one. Decision 2026-11-24: a fixed list in
 * GOOGLE_CALENDAR_EXTRA_IDS, because the current OAuth scope (calendar.events.owned) reads owned calendars but cannot
 * list them. Format: «Facultad:timed=<id>,Familia=<id>». «:timed» marks a calendar whose timed events always count as busy
 * and whose all-day events never do (Facultad). IDs are configuration, never written to logs, replies or Git.
 */
export interface ReadCalendar {name:string;id:string;timedAlwaysBusy:boolean}
const entry=/^([\p{L}\p{N} ._-]{1,40})(:timed)?=([A-Za-z0-9._%+-]{1,200}@group\.calendar\.google\.com)$/u;
export function parseExtraCalendars(value:string|undefined):ReadCalendar[] {
  if(!value?.trim())return [];
  const list=value.split(',').map(s=>s.trim()).filter(Boolean).map(s=>{
    const m=entry.exec(s);
    // The value is never echoed: it holds calendar IDs.
    if(!m)throw new Error('invalid_extra_calendars');
    return {name:m[1]!.trim(),id:m[3]!,timedAlwaysBusy:!!m[2]};
  });
  if(list.length>5||new Set(list.map(c=>c.id)).size!==list.length||new Set(list.map(c=>c.name.toLowerCase())).size!==list.length||list.some(c=>c.name.toLowerCase()==='principal'))throw new Error('invalid_extra_calendars');
  return list;
}

/** Writable names contain no provider IDs. Familia is an unconditional deny even if misconfigured. */
export function parseWritableCalendars(value:string|undefined,extras:ReadCalendar[]):string[] {
  if(!value?.trim())return [];
  const names=value.split(',').map(name=>name.trim()).filter(Boolean);
  if(names.length>5||names.some(name=>!/^[\p{L}\p{N} ._-]{1,40}$/u.test(name)))throw new Error('invalid_writable_calendars');
  const byName=new Map(extras.map(extra=>[extra.name.toLocaleLowerCase('es'),extra.name]));
  const canonical=names.map(name=>{
    if(name.toLocaleLowerCase('es')==='familia')throw new Error('invalid_writable_calendars');
    const found=byName.get(name.toLocaleLowerCase('es'));if(!found)throw new Error('invalid_writable_calendars');return found;
  });
  if(new Set(canonical.map(name=>name.toLocaleLowerCase('es'))).size!==canonical.length)throw new Error('invalid_writable_calendars');
  return canonical;
}
