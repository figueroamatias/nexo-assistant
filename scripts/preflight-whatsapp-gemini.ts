// Configuration-only gate for the isolated integration service. No network or .env loading.
import { readConfig } from '../src/config.js';

const config=readConfig();
if(config.CHANNEL_MODE!=='disabled'||config.WHATSAPP_SEND_ENABLED||config.TRANSCRIPTION_PROVIDER!=='disabled'||
  config.WHATSAPP_BUDGET_MICROS!==0||!config.CONVERSATION_ENABLED||
  config.CONVERSATION_LLM_PROVIDER!=='gemini'||config.GEMINI_CONVERSATION_MODEL!=='gemini-3.5-flash-lite'||
  !config.GEMINI_API_KEY)
  throw new Error('integration_preflight_rejected');
process.stdout.write('integration_preflight_ok: channel disabled; Gemini configured privately; no provider call made\n');
