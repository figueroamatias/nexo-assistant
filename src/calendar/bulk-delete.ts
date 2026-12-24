import { z } from 'zod';
import { createHash } from 'node:crypto';
import { CalendarError,type CalendarEvent } from './http.js';

/** Most events one «borrar varios» proposal may hold, and the longest list text that still fits in one message. */
export const BULK_MAX_EVENTS=30;
export const BULK_MAX_LIST_CHARS=3000;
const plain=(value:string)=>value.normalize('NFD').replace(/\p{M}/gu,'').toLowerCase().replace(/\s+/g,' ').trim();
const sameWord=(a:string,b:string)=>a===b||a+'s'===b||b+'s'===a||a+'es'===b||b+'es'===a;
/**
 * Whole-title match, ignoring case and accents, with a simple singular/plural per word («trabajo» = «Trabajos»).
 * Never a substring: «trabajo» does not match «Trabajo final» or «Reunión de trabajo».
 */
export function titleMatches(summary:string,wanted:string):boolean {
  const a=plain(summary).split(' '),b=plain(wanted).split(' ');
  return b[0]!==''&&a.length===b.length&&a.every((word,i)=>sameWord(word,b[i]!));
}
/** What the confirmed preview remembers about each event: only these IDs may be deleted, in this calendar, if the etag still matches. */
const selectionSchema=z.array(z.object({i:z.string().min(1).max(1024),c:z.string().min(1).max(40),e:z.string().min(1).max(1024),d:z.string().max(300),s:z.string().max(1024).optional(),h:z.string().max(64).optional()}).strict()).min(1).max(BULK_MAX_EVENTS);
/**
 * What the user saw of an event, without its etag. Times as instants: Google may write the same time with another offset.
 */
export function fingerprint(event:CalendarEvent):string {
  const at=(p:CalendarEvent['start'])=>p?.date??(p?.dateTime?Date.parse(p.dateTime):null);
  return createHash('sha256').update(JSON.stringify([event.status??'confirmed',event.summary??'',at(event.start),at(event.end),event.recurringEventId??'',event.colorId??'',event.transparency??''])).digest('hex');
}
export type BulkSelection=z.infer<typeof selectionSchema>;
export function parseSelection(value:string|undefined):BulkSelection {
  try {return selectionSchema.parse(JSON.parse(value??''));}
  catch {throw new CalendarError('invalid');}
}
