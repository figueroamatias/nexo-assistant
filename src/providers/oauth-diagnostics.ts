import { stdoutSafeLog } from '../logging.js';
/** Non-sensitive OAuth lifecycle record: never tokens, codes, emails or owner IDs. */
export interface OAuthDiagnostic {
  provider:'gmail'|'calendar';
  account:'personal'|'university'|'primary';
  event:'connected'|'refreshed'|'refresh_failed';
  /** Seconds Google reports for a time-limited refresh token; null when Google sends none. */
  refreshTokenExpiresIn:number|null;
  status?:number;
}
export type OAuthDiagnosticSink=(diagnostic:OAuthDiagnostic)=>void;
export const noOAuthDiagnostics:OAuthDiagnosticSink=()=>{};
/** One JSON line in the same shape as the service logs, readable from Render logs. */
export const stdoutOAuthDiagnostics:OAuthDiagnosticSink=d=>{
  const record:OAuthDiagnostic={provider:d.provider,account:d.account,event:d.event,refreshTokenExpiresIn:d.refreshTokenExpiresIn,...(d.status?{status:d.status}:{})};
  stdoutSafeLog({code:'oauth_diagnostic',...record});
};
