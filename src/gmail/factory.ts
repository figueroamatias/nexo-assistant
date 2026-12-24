import type { Config } from '../config.js';
import type { Database } from '../providers/database.js';
import { GmailOAuth } from './oauth.js';
import { GmailService } from './service.js';
import { gmailClassifier } from './classifier.js';
import { stdoutOAuthDiagnostics } from '../providers/oauth-diagnostics.js';
export function createGmail(db:Database,config:Config):GmailService|undefined {
  if(!config.GMAIL_ENABLED)return undefined;
  return new GmailService(new GmailOAuth(db,{clientId:config.GOOGLE_GMAIL_CLIENT_ID!,clientSecret:config.GOOGLE_GMAIL_CLIENT_SECRET!,redirectUri:config.GOOGLE_GMAIL_REDIRECT_URI!,encryptionKey:config.GOOGLE_GMAIL_ENCRYPTION_KEY!,uccDomain:config.GOOGLE_GMAIL_UCC_DOMAIN!,personalEmail:config.GOOGLE_GMAIL_PERSONAL_EMAIL!,uccEmail:config.GOOGLE_GMAIL_UCC_EMAIL!,diagnostics:stdoutOAuthDiagnostics}),config.CONVERSATION_LLM_PROVIDER==='gemini'?gmailClassifier(config.GEMINI_API_KEY!,config.GEMINI_CONVERSATION_MODEL!):undefined);
}
