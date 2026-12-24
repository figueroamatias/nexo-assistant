/** Logs accept operational categories and bounded counters only, never arbitrary strings or nested objects. */
const codes=new Set(['ingress','request_rejected','dependency_failure','database_pool_error','worker_retry',
  'draft_fields_rejected','automation_pass_failed','automation_owner_failed','automation_lease_lost','automation_task',
  'automation_failed','automation_alert_skipped','automation_wake','gmail_review','morning_summary','oauth_diagnostic','agenda_sources','agenda_legacy_shape','memory_proposal_rejected','delete_request_not_agenda','mail_answer_fallback']);
const errors=new Set(['unknown','reconnect','not_connected','permission','conflict','invalid','missing','stale','too_large',
  'rate_limit','not_found','ambiguous','folder_missing','folder_exists','exists','rename','city_missing','ambiguous_city','itinerary_date','itinerary_size','unavailable','timeout',
  'user_unavailable','invalid_user_context','llm_provider_unavailable','llm_rate_limited','llm_connection_error',
  'llm_timeout','llm_provider_error','llm_invalid_answer','llm_input_too_large','llm_response_too_large','llm_empty_response','llm_invalid_envelope_schema','network','provider_unavailable','calendar_unavailable','gmail_unavailable']);
const reasons=new Set(['channel_disabled','signature_invalid','receiver_unconfigured','payload_invalid','unsupported_change',
  'receiver_mismatch','message_shape_invalid','sender_not_allowed','message_type_unsupported','duplicate_in_payload',
  'persisted','duplicate','identity_unavailable','authorization_or_conflict','disabled','window_closed','no_admin']);
const fields=new Set(['ownerId','account','to','subject','body','cc','bcc','timezone','title','start','end','eventId',
  'agentReminders','reminders','allDay','priority','hasTime','due','before','reminderId','folder','noteId','mode']);
const types=new Set(['calendar.create','calendar.create_many','calendar.update','calendar.delete','calendar.delete_many','gmail.send','notes.create','notes.update',
  'notes.folder','notes.itinerary','reminder.create','reminder.update','reminder.cancel','budget.update','memory.save','itinerary.offer']);
const tasks=new Set(['gmail.personal','gmail.university','calendar','notes','summary.morning']);
const number=(v:unknown)=>typeof v==='number'&&Number.isSafeInteger(v)&&v>=0&&v<=1e12;
export const safeErrorCode=(value:unknown):string=>typeof value==='string'&&errors.has(value)?value:'unknown';
export function safeLogRecord(entry:Record<string,unknown>):Record<string,unknown> {
  const out:Record<string,unknown>={};
  const pick=(key:string,allowed:Set<string>)=>{if(typeof entry[key]==='string'&&allowed.has(entry[key] as string))out[key]=entry[key];};
  pick('code',codes);pick('reason',reasons);pick('task',tasks);pick('type',types);
  pick('account',new Set(['personal','university','primary']));pick('provider',new Set(['gmail','calendar']));
  pick('event',new Set(['connected','refreshed','refresh_failed']));pick('mode',new Set(['cursor','search']));pick('shape',new Set(['agenda.search','calendar.list','notes.search']));pick('rejection',new Set(['cita','de','destino','valor','dia','hora','inseguro']));
  pick('calendar',new Set(['ok','not_connected','unavailable']));pick('notes',new Set(['ok','not_connected','unavailable']));
  if('error' in entry)out.error=safeErrorCode(entry.error);
  if(typeof entry.status==='string'&&['ok','failed','pending','blocked','unknown','sent','skipped','deferred'].includes(entry.status))out.status=entry.status;
  else if(number(entry.status)&&Number(entry.status)>=100&&Number(entry.status)<=599)out.status=entry.status;
  for(const key of ['count','seen','alerts','failures','threshold','refreshTokenExpiresIn','noteCount'])if(number(entry[key]))out[key]=entry[key];
  if(entry.refreshTokenExpiresIn===null)out.refreshTokenExpiresIn=null;
  if(typeof entry.request_id==='string'&&/^req-[a-z0-9]{1,12}$/.test(entry.request_id))out.request_id=entry.request_id;
  if(typeof entry.event_ref==='string'&&/^[a-f0-9]{16,64}$/.test(entry.event_ref))out.event_ref=entry.event_ref;
  if(typeof entry.job_id==='string'&&/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(entry.job_id))out.job_id=entry.job_id;
  if(Array.isArray(entry.fields))out.fields=entry.fields.filter(v=>typeof v==='string'&&fields.has(v)).slice(0,12);
  if(entry.skipped&&typeof entry.skipped==='object') {
    const skipped=entry.skipped as Record<string,unknown>;
    out.skipped=Object.fromEntries(['missing','read','sender_never','category','not_important','duplicate']
      .filter(key=>number(skipped[key])).map(key=>[key,skipped[key]]));
  }
  return out;
}
export const stdoutSafeLog=(entry:Record<string,unknown>)=>{
  process.stdout.write(JSON.stringify({level:30,time:Date.now(),...safeLogRecord(entry)})+'\n');
};
/** Pino resets the bindings formatter on child loggers. Filter the final JSON as a last boundary as well. */
export function safeLogLine(line:string):string {
  try {
    const record=JSON.parse(line) as Record<string,unknown>;
    return JSON.stringify({level:[10,20,30,40,50,60].includes(Number(record.level))?Number(record.level):30,
      time:Date.now(),...safeLogRecord(record)})+'\n';
  } catch {return JSON.stringify({level:50,code:'dependency_failure'})+'\n';}
}
