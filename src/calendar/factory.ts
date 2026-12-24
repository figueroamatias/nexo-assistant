import type { Config } from '../config.js';
import { parseExtraCalendars,parseWritableCalendars } from './calendars.js';
import type { Database } from '../providers/database.js';
import { CalendarOAuth } from './oauth.js';
import { stdoutOAuthDiagnostics } from '../providers/oauth-diagnostics.js';
import { CalendarService } from './service.js';
export function createCalendar(db:Database,config:Config):CalendarService|undefined {
  if(!config.CALENDAR_ENABLED)return undefined;
  const extra=parseExtraCalendars(config.GOOGLE_CALENDAR_EXTRA_IDS);
  return new CalendarService(new CalendarOAuth(db,{clientId:config.GOOGLE_CALENDAR_CLIENT_ID!,clientSecret:config.GOOGLE_CALENDAR_CLIENT_SECRET!,redirectUri:config.GOOGLE_CALENDAR_REDIRECT_URI!,encryptionKey:config.GOOGLE_CALENDAR_ENCRYPTION_KEY!,...(config.GOOGLE_CALENDAR_EMAIL?{expectedEmail:config.GOOGLE_CALENDAR_EMAIL}:{}),diagnostics:stdoutOAuthDiagnostics}),extra,parseWritableCalendars(config.GOOGLE_CALENDAR_WRITABLE,extra));
}
