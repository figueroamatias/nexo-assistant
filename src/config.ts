import { z } from 'zod';
import { parseExtraCalendars,parseWritableCalendars } from './calendar/calendars.js';
const schema = z.object({
  NODE_ENV: z.enum(['development','test','production']).default('development'),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  DATABASE_URL: z.string().refine(v => {try {return ['postgres:','postgresql:'].includes(new URL(v).protocol);}catch{return false;}}),
  DATABASE_CA_FILE: z.string().optional(),
  CHANNEL_MODE: z.enum(['disabled','verify_only','local','whatsapp']).default('disabled'),
  // Operational metadata only: App ID never substitutes for the webhook account/phone IDs.
  META_APP_ID: z.preprocess(v=>v===''?undefined:v,z.string().regex(/^\d+$/).optional()),
  META_WEBHOOK_CALLBACK_URL: z.preprocess(v=>v===''?undefined:v,z.url().refine(v=>{
    try {
      const u=new URL(v);
      return u.protocol==='https:' && !u.username && !u.password && !u.search && !u.hash && u.pathname==='/webhooks/meta';
    } catch {return false;}
  }).optional()),
  META_APP_SECRET: z.string().min(16).optional(), META_VERIFY_TOKEN: z.string().min(16).optional(),
  WHATSAPP_ALLOWED_USER: z.string().regex(/^\d{6,20}$/).optional(),
  WHATSAPP_ALLOWED_USERS: z.string().regex(/^\d{6,20}(,\d{6,20})*$/).optional(),
  META_WABA_ID: z.string().regex(/^\d+$/).optional(),
  META_PHONE_NUMBER_ID: z.string().regex(/^\d+$/).optional(),
  META_ACCESS_TOKEN: z.string().min(1).optional(),
  META_GRAPH_VERSION: z.string().regex(/^v\d+\.0$/).optional(),
  WHATSAPP_SEND_ENABLED: z.enum(['true','false']).default('false').transform(v=>v==='true'),
  WHATSAPP_BUDGET_MICROS: z.coerce.number().int().min(0).max(1e12).default(0),
  WHATSAPP_SERVICE_MAX_COST_MICROS: z.coerce.number().int().positive().max(1e9).optional(),
  WHATSAPP_BUDGET_CURRENCY: z.string().regex(/^[A-Z]{3}$/).optional(),
  WHATSAPP_PRICING_VALID_UNTIL: z.iso.datetime().optional(),
  WHATSAPP_PRICING_SOURCE: z.url().refine(v=>{const u=new URL(v);return u.protocol==='https:' && ['developers.facebook.com','business.whatsapp.com','www.whatsapp.com','business.whatsappbusiness.com'].includes(u.hostname);}).optional(),
  TRANSCRIPTION_PROVIDER: z.enum(['disabled','gemini']).default('disabled'),
  CONVERSATION_ENABLED: z.enum(['true','false']).default('false').transform(v=>v==='true'),
  CALENDAR_ENABLED: z.enum(['true','false']).default('false').transform(v=>v==='true'),
  GMAIL_ENABLED: z.enum(['true','false']).default('false').transform(v=>v==='true'),
  NOTES_ENABLED: z.enum(['true','false']).default('false').transform(v=>v==='true'),
  NOTES_ATOMIC_COMMITS: z.enum(['true','false']).default('true').transform(v=>v==='true'),
  NOTES_ENCRYPTION_KEY: z.string().refine(v=>Buffer.from(v,'base64').length===32).optional(),
  // Repositories that must never be used as a vault (the code repository).
  NOTES_FORBIDDEN_REPOS: z.string().regex(/^[A-Za-z0-9._/-]+(,[A-Za-z0-9._/-]+)*$/).default('figueroamatias/nexo-bot'),
  GOOGLE_GMAIL_CLIENT_ID: z.string().min(1).optional(),
  GOOGLE_GMAIL_CLIENT_SECRET: z.string().min(1).optional(),
  GOOGLE_GMAIL_ENCRYPTION_KEY: z.string().refine(v=>Buffer.from(v,'base64').length===32).optional(),
  GOOGLE_GMAIL_REDIRECT_URI: z.url().refine(v=>{const u=new URL(v);return !u.username&&!u.password&&!u.search&&!u.hash&&u.pathname==='/oauth/gmail/callback'&&(u.protocol==='https:'||(u.protocol==='http:'&&['localhost','127.0.0.1','[::1]'].includes(u.hostname)));}).optional(),
  GOOGLE_GMAIL_UCC_DOMAIN: z.string().regex(/^[a-z0-9.-]+$/).optional(),
  GOOGLE_GMAIL_PERSONAL_EMAIL: z.email().optional(),
  GOOGLE_GMAIL_UCC_EMAIL: z.email().optional(),
  GOOGLE_CALENDAR_CLIENT_ID: z.string().min(1).optional(),
  GOOGLE_CALENDAR_CLIENT_SECRET: z.string().min(1).optional(),
  GOOGLE_CALENDAR_EMAIL: z.email().optional(),
  // Extra calendars read (never written): «Nombre[:timed]=<id>,…». Validated without echoing the value (it holds IDs).
  GOOGLE_CALENDAR_EXTRA_IDS: z.string().max(2000).refine(v=>{try {parseExtraCalendars(v);return true;} catch {return false;}}).optional(),
  // Calendar names only; provider IDs remain exclusively in GOOGLE_CALENDAR_EXTRA_IDS.
  GOOGLE_CALENDAR_WRITABLE: z.string().max(250).optional(),
  GOOGLE_CALENDAR_ENCRYPTION_KEY: z.string().refine(v=>Buffer.from(v,'base64').length===32).optional(),
  GOOGLE_CALENDAR_REDIRECT_URI: z.url().refine(v=>{
    const u=new URL(v);return !u.username&&!u.password&&!u.search&&!u.hash&&u.pathname==='/oauth/calendar/callback'&&(u.protocol==='https:'||(u.protocol==='http:'&&['localhost','127.0.0.1','[::1]'].includes(u.hostname)));
  }).optional(),
  CONVERSATION_LLM_PROVIDER: z.enum(['disabled','gemini']).default('disabled'),
  GEMINI_CONVERSATION_MODEL: z.string().regex(/^[a-zA-Z0-9.-]+$/).optional(),
  GEMINI_API_KEY: z.string().min(1).optional(),
  GEMINI_TRANSCRIPTION_MODEL: z.string().regex(/^[a-zA-Z0-9.-]+$/).optional(),
  // Tokens reserved per conversational turn before calling Gemini (lifetime usage_budgets counter).
  GEMINI_LLM_RESERVATION_TOKENS: z.coerce.number().int().min(1024).max(32768).default(9000),
  AUDIO_MAX_BYTES: z.coerce.number().int().min(1).max(10*1024*1024).default(8*1024*1024),
  PROVIDER_TIMEOUT_MS: z.coerce.number().int().min(100).max(120000).default(20000),
  WORKER_POLL_MS: z.coerce.number().int().min(100).default(1000),
  // Stage 8: hourly Gmail/Calendar/notes checks and reminder queuing. Supabase pg_cron wakes the service when there is work.
  AUTOMATIONS_ENABLED: z.enum(['true','false']).default('false').transform(v=>v==='true'),
  AUTOMATION_POLL_MS: z.coerce.number().int().min(10000).max(3600000).default(300000),
  AUTOMATION_WAKE_SECRET: z.string().min(32).optional(),
  AUTOMATION_FAILURE_THRESHOLD: z.coerce.number().int().min(1).max(100).default(3),
  AUTOMATION_FAILURE_ALERTS_ENABLED: z.enum(['true','false']).default('false').transform(v=>v==='true'),
  AUTOMATION_FAILURE_ADMIN_ID: z.uuid().optional(),
});
export function readConfig(env: NodeJS.ProcessEnv = process.env) {
  const result = schema.safeParse(env);
  if (!result.success) throw new Error(`Invalid configuration: ${result.error.issues.map(i => i.path.join('.')).join(', ')}`);
  try {parseWritableCalendars(result.data.GOOGLE_CALENDAR_WRITABLE,parseExtraCalendars(result.data.GOOGLE_CALENDAR_EXTRA_IDS));}
  catch {throw new Error('Invalid configuration: GOOGLE_CALENDAR_WRITABLE');}
  if(result.data.CALENDAR_ENABLED&&(!result.data.GOOGLE_CALENDAR_CLIENT_ID||!result.data.GOOGLE_CALENDAR_CLIENT_SECRET||!result.data.GOOGLE_CALENDAR_REDIRECT_URI||!result.data.GOOGLE_CALENDAR_ENCRYPTION_KEY))throw new Error('Invalid configuration: Calendar OAuth credentials required');
  if(result.data.CALENDAR_ENABLED&&result.data.NODE_ENV==='production'&&!result.data.GOOGLE_CALENDAR_EMAIL)throw new Error('Invalid configuration: Calendar account address required in production');
  if(result.data.GMAIL_ENABLED&&(!result.data.GOOGLE_GMAIL_CLIENT_ID||!result.data.GOOGLE_GMAIL_CLIENT_SECRET||!result.data.GOOGLE_GMAIL_REDIRECT_URI||!result.data.GOOGLE_GMAIL_ENCRYPTION_KEY||!result.data.GOOGLE_GMAIL_UCC_DOMAIN||!result.data.GOOGLE_GMAIL_PERSONAL_EMAIL||!result.data.GOOGLE_GMAIL_UCC_EMAIL))throw new Error('Invalid configuration: Gmail OAuth credentials and account addresses required');
  if(result.data.AUTOMATIONS_ENABLED&&!['local','whatsapp'].includes(result.data.CHANNEL_MODE))throw new Error('Invalid configuration: automations require an enabled channel');
  if(result.data.AUTOMATION_FAILURE_ALERTS_ENABLED&&!result.data.AUTOMATION_FAILURE_ADMIN_ID)throw new Error('Invalid configuration: failure alerts require an administrator');
  if(result.data.NOTES_ENABLED&&!result.data.NOTES_ENCRYPTION_KEY)throw new Error('Invalid configuration: notes encryption key required');
  if(result.data.CHANNEL_MODE==='verify_only') {
    if(!result.data.META_VERIFY_TOKEN)throw new Error('Invalid configuration: Meta verification token required');
    if(result.data.WHATSAPP_SEND_ENABLED || result.data.TRANSCRIPTION_PROVIDER!=='disabled' || result.data.WHATSAPP_BUDGET_MICROS!==0 || result.data.CONVERSATION_ENABLED || result.data.CONVERSATION_LLM_PROVIDER!=='disabled' || result.data.CALENDAR_ENABLED || result.data.GMAIL_ENABLED || result.data.NOTES_ENABLED || result.data.AUTOMATIONS_ENABLED)
      throw new Error('Invalid configuration: verify_only requires disabled providers and zero budget');
  }
  if(result.data.CHANNEL_MODE==='whatsapp' && (!result.data.META_APP_SECRET||!result.data.META_VERIFY_TOKEN))
    throw new Error('Invalid configuration: Meta webhook credentials required');
  if(result.data.WHATSAPP_SEND_ENABLED && (!result.data.META_WABA_ID || !result.data.META_PHONE_NUMBER_ID || !result.data.META_ACCESS_TOKEN || !result.data.META_GRAPH_VERSION))
    throw new Error('Invalid configuration: Meta transport credentials required');
  if(result.data.TRANSCRIPTION_PROVIDER==='gemini' && (!result.data.GEMINI_API_KEY || !result.data.GEMINI_TRANSCRIPTION_MODEL))
    throw new Error('Invalid configuration: Gemini transcription credentials required');
  if(result.data.CONVERSATION_LLM_PROVIDER==='gemini' && (!result.data.CONVERSATION_ENABLED || !result.data.GEMINI_API_KEY || !result.data.GEMINI_CONVERSATION_MODEL))
    throw new Error('Invalid configuration: Gemini conversation requires explicit enablement and credentials');
  return result.data;
}
export type Config = ReturnType<typeof readConfig>;
export function messageProcessingEnabled(config:Config) {return config.CHANNEL_MODE==='local'||config.CHANNEL_MODE==='whatsapp';}
export function allowedUsers(config: Config) {return (config.WHATSAPP_ALLOWED_USERS ?? config.WHATSAPP_ALLOWED_USER??'').split(',').filter(Boolean);}
