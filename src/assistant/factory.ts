import type { Config } from '../config.js';
import type { Database } from '../providers/database.js';
import { ConversationEngine } from './conversation.js';
import { DisabledInterpreter, GeminiInterpreter, GeminiNotesAnswerer, GeminiMailAnswerer } from './gemini.js';
import { HybridMemory } from './memory.js';
import { createCalendar } from '../calendar/factory.js';
import { parseExtraCalendars } from '../calendar/calendars.js';
import type { CalendarService } from '../calendar/service.js';
import { createGmail } from '../gmail/factory.js';
import type { GmailService } from '../gmail/service.js';
import { createNotes } from '../notes/factory.js';
import type { NotesService } from '../notes/service.js';
import { RemindersService } from '../reminders/service.js';
import { MetaBudgetActions } from '../services/meta-budget.js';
import { stdoutSafeLog } from '../logging.js';

/** External actions remain opt-in; Calendar always uses the existing confirmation engine. */
export function createAssistant(db:Database,config:Config,calendar:CalendarService|undefined=createCalendar(db,config),gmail:GmailService|undefined=createGmail(db,config),notes:NotesService|undefined=createNotes(db,config),reminders:RemindersService|undefined=config.AUTOMATIONS_ENABLED?new RemindersService(db):undefined) {
  const llm=config.CONVERSATION_LLM_PROVIDER==='gemini'
    ? new GeminiInterpreter({apiKey:config.GEMINI_API_KEY!,model:config.GEMINI_CONVERSATION_MODEL!,
      timeoutMs:Math.min(60000,config.PROVIDER_TIMEOUT_MS),maxOutputTokens:2048})
    : new DisabledInterpreter();
  return new ConversationEngine(db,llm,calendar,{log:stdoutSafeLog,memory:new HybridMemory(),calendarNames:['Principal',...parseExtraCalendars(config.GOOGLE_CALENDAR_EXTRA_IDS).map(c=>c.name)],gmail,notes,reminders,budget:new MetaBudgetActions(db),...(notes&&config.CONVERSATION_LLM_PROVIDER==='gemini'?{notesAnswer:new GeminiNotesAnswerer({apiKey:config.GEMINI_API_KEY!,model:config.GEMINI_CONVERSATION_MODEL!,timeoutMs:Math.min(30000,config.PROVIDER_TIMEOUT_MS)})}:{}),...(gmail&&config.CONVERSATION_LLM_PROVIDER==='gemini'?{mailAnswer:new GeminiMailAnswerer({apiKey:config.GEMINI_API_KEY!,model:config.GEMINI_CONVERSATION_MODEL!,timeoutMs:Math.min(30000,config.PROVIDER_TIMEOUT_MS)})}:{}),llmBudgetTokens:config.GEMINI_LLM_RESERVATION_TOKENS});
}
