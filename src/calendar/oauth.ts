import { createCipheriv,createDecipheriv,createHash,randomBytes } from 'node:crypto';
import { z } from 'zod';
import { asUser,type Database,type Queryable } from '../providers/database.js';
import { CalendarError,GoogleHttp } from './http.js';
import { noOAuthDiagnostics,type OAuthDiagnosticSink } from '../providers/oauth-diagnostics.js';

export const calendarScope='https://www.googleapis.com/auth/calendar.events.owned';
const hash=(value:string)=>createHash('sha256').update(value).digest('hex');
const secret=()=>randomBytes(32).toString('base64url');
const tokensSchema=z.object({access_token:z.string().min(1).max(16000),refresh_token:z.string().min(1).max(16000).optional(),expires_in:z.number().int().positive().max(86400),scope:z.string().optional(),token_type:z.literal('Bearer'),refresh_token_expires_in:z.number().int().nonnegative().optional()});
const identityScope='openid email';
const userinfoSchema=z.object({email:z.email(),email_verified:z.boolean()});
export interface OAuthOptions {clientId:string;clientSecret:string;redirectUri:string;encryptionKey:string;
  /** When set, consent also asks for openid email and only this Google account can be linked. */
  expectedEmail?:string;diagnostics?:OAuthDiagnosticSink}
export class TokenCipher {
  private key:Buffer;
  constructor(key:string) {this.key=Buffer.from(key,'base64');if(this.key.length!==32)throw new Error('calendar_key_required');}
  encrypt(owner:string,value:unknown):string {
    const iv=randomBytes(12);const cipher=createCipheriv('aes-256-gcm',this.key,iv);cipher.setAAD(Buffer.from(owner));
    return Buffer.concat([iv,cipher.update(JSON.stringify(value)),cipher.final(),cipher.getAuthTag()]).toString('base64');
  }
  decrypt<T>(owner:string,value:string):T {
    try {const data=Buffer.from(value,'base64');const decipher=createDecipheriv('aes-256-gcm',this.key,data.subarray(0,12));decipher.setAAD(Buffer.from(owner));decipher.setAuthTag(data.subarray(-16));return JSON.parse(Buffer.concat([decipher.update(data.subarray(12,-16)),decipher.final()]).toString('utf8')) as T;}
    catch {throw new CalendarError('reconnect');}
  }
}
export class CalendarOAuth {
  readonly cipher:TokenCipher;
  constructor(readonly db:Database,readonly options:OAuthOptions,readonly http=new GoogleHttp(),private now=()=>new Date()) {this.cipher=new TokenCipher(options.encryptionKey);}
  /** Trusted operator/identity resolver only. No HTTP endpoint accepts an owner ID. */
  async issueTicket(owner:string):Promise<string> {
    const ticket=secret();
    await asUser(this.db,owner,async client=>{
      await client.query('DELETE FROM nexo.calendar_oauth_requests WHERE owner_id=$1',[owner]);
      await client.query('INSERT INTO nexo.calendar_oauth_requests(owner_id,ticket_hash,expires_at) VALUES($1,$2,$3)',[owner,hash(ticket),new Date(this.now().getTime()+600000)]);
    });return ticket;
  }
  async start(ticket:string):Promise<{url:string;browser:string}> {
    if(!/^[\w-]{43}$/.test(ticket))throw new CalendarError('invalid');
    // Narrow lookup function returns only the active owner for a random, expiring ticket.
    const owner=String((await this.db.query('SELECT nexo.calendar_oauth_owner($1,false) AS owner',[hash(ticket)])).rows[0]?.owner??'');
    if(!owner)throw new CalendarError('invalid');
    const state=secret(),browser=secret(),verifier=secret();
    await asUser(this.db,owner,async client=>{
      const result=await client.query(`UPDATE nexo.calendar_oauth_requests SET ticket_hash=NULL,state_hash=$3,browser_hash=$4,verifier=$5
        WHERE owner_id=$1 AND ticket_hash=$2 AND expires_at>$6 RETURNING owner_id`,[owner,hash(ticket),hash(state),hash(browser),this.cipher.encrypt(owner,verifier),this.now()]);
      if(result.rows.length!==1)throw new CalendarError('invalid');
    });
    const url=new URL('https://accounts.google.com/o/oauth2/v2/auth');
    url.search=new URLSearchParams({client_id:this.options.clientId,redirect_uri:this.options.redirectUri,response_type:'code',scope:this.options.expectedEmail?`${calendarScope} ${identityScope}`:calendarScope,access_type:'offline',prompt:'consent',state,code_challenge:hashChallenge(verifier),code_challenge_method:'S256'}).toString();
    return {url:url.toString(),browser};
  }
  async callback(state:string,browser:string,code?:string,denied=false):Promise<void> {
    if(!/^[\w-]{43}$/.test(state)||!/^[\w-]{43}$/.test(browser)||(!denied&&(!code||code.length>4096)))throw new CalendarError('invalid');
    const owner=String((await this.db.query('SELECT nexo.calendar_oauth_owner($1,true) AS owner',[hash(state)])).rows[0]?.owner??'');
    if(!owner)throw new CalendarError('invalid');
    const verifier=await asUser(this.db,owner,async client=>{
      const result=await client.query(`DELETE FROM nexo.calendar_oauth_requests WHERE owner_id=$1 AND state_hash=$2 AND browser_hash=$3 AND expires_at>$4 RETURNING verifier`,[owner,hash(state),hash(browser),this.now()]);
      if(result.rows.length!==1)throw new CalendarError('invalid');
      return this.cipher.decrypt<string>(owner,String(result.rows[0]!.verifier));
    });
    if(denied)throw new CalendarError('permission');
    const token=tokensSchema.parse(await this.exchange({grant_type:'authorization_code',code:code!,redirect_uri:this.options.redirectUri,code_verifier:verifier}));
    if(!token.refresh_token||!token.scope?.split(' ').includes(calendarScope))throw new CalendarError('permission');
    if(this.options.expectedEmail) {
      const parsed=userinfoSchema.safeParse(await this.http.request('https://www.googleapis.com/oauth2/v3/userinfo',{headers:{authorization:`Bearer ${token.access_token}`}}));
      if(!parsed.success||!parsed.data.email_verified||parsed.data.email.toLowerCase()!==this.options.expectedEmail.toLowerCase()) {
        // Do not keep a grant from an unexpected account.
        await this.http.request('https://oauth2.googleapis.com/revoke',{method:'POST',headers:{'content-type':'application/x-www-form-urlencoded'},body:new URLSearchParams({token:token.refresh_token})}).catch(()=>undefined);
        throw new CalendarError('permission');
      }
    }
    await asUser(this.db,owner,async client=>{
      await client.query('SELECT owner_id FROM nexo.calendar_connections WHERE owner_id=$1 FOR UPDATE',[owner]);
      // A verified same-account reconnect keeps local-only priority and agent reminders; the reset
      // sync_token forces a full resync that cancels stale rows. An unverified account starts empty.
      if(!this.options.expectedEmail)await client.query('DELETE FROM nexo.calendar_events WHERE owner_id=$1',[owner]);
      await client.query(`INSERT INTO nexo.calendar_connections(owner_id,credentials,expires_at) VALUES($1,$2,$3)
        ON CONFLICT(owner_id) DO UPDATE SET credentials=excluded.credentials,expires_at=excluded.expires_at,generation=gen_random_uuid(),sync_token=NULL`,[owner,this.cipher.encrypt(owner,{access:token.access_token,refresh:token.refresh_token}),new Date(this.now().getTime()+token.expires_in*1000)]);
    });
    this.diagnostics({provider:'calendar',account:'primary',event:'connected',refreshTokenExpiresIn:token.refresh_token_expires_in??null});
  }
  private get diagnostics():OAuthDiagnosticSink {return this.options.diagnostics??noOAuthDiagnostics;}
  private exchange(fields:Record<string,string>) {
    return this.http.request('https://oauth2.googleapis.com/token',{method:'POST',headers:{'content-type':'application/x-www-form-urlencoded'},body:new URLSearchParams({...fields,client_id:this.options.clientId,client_secret:this.options.clientSecret})});
  }
  /** Owner row lock serializes refresh, synchronization and writes across processes. */
  async connection(client:Queryable,owner:string):Promise<{access:string;generation:string;syncToken?:string}> {
    const row=(await client.query('SELECT * FROM nexo.calendar_connections WHERE owner_id=$1 FOR UPDATE',[owner])).rows[0];
    if(!row?.credentials)throw new CalendarError('not_connected');
    let data=this.cipher.decrypt<{access:string;refresh:string}>(owner,String(row.credentials));
    if(new Date(String(row.expires_at)).getTime()<=this.now().getTime()+60000) {
      let token:z.infer<typeof tokensSchema>;
      try {token=tokensSchema.parse(await this.exchange({grant_type:'refresh_token',refresh_token:data.refresh}));}
      catch(error) {
        if(error instanceof CalendarError)this.diagnostics({provider:'calendar',account:'primary',event:'refresh_failed',refreshTokenExpiresIn:null,status:error.status});
        if(error instanceof CalendarError&&[400,401].includes(error.status))throw new CalendarError('reconnect');throw error;
      }
      this.diagnostics({provider:'calendar',account:'primary',event:'refreshed',refreshTokenExpiresIn:token.refresh_token_expires_in??null});
      data={access:token.access_token,refresh:token.refresh_token??data.refresh};
      await client.query('UPDATE nexo.calendar_connections SET credentials=$2,expires_at=$3 WHERE owner_id=$1',[owner,this.cipher.encrypt(owner,data),new Date(this.now().getTime()+token.expires_in*1000)]);
    }
    return {access:data.access,generation:String(row.generation),...(row.sync_token?{syncToken:String(row.sync_token)}:{})};
  }
  /** Explicit account disconnection only; keep encrypted token on provider failure so revocation can be retried. */
  async revoke(owner:string):Promise<void> {
    await asUser(this.db,owner,async client=>{
      const row=(await client.query('SELECT credentials FROM nexo.calendar_connections WHERE owner_id=$1 FOR UPDATE',[owner])).rows[0];
      if(row?.credentials) {
        const data=this.cipher.decrypt<{refresh:string}>(owner,String(row.credentials));
        try {await this.http.request('https://oauth2.googleapis.com/revoke',{method:'POST',headers:{'content-type':'application/x-www-form-urlencoded'},body:new URLSearchParams({token:data.refresh})});}
        catch(error) {if(!(error instanceof CalendarError&&error.status===400))throw error;}
      }
      await client.query('DELETE FROM nexo.calendar_connections WHERE owner_id=$1',[owner]);
      await client.query('DELETE FROM nexo.calendar_events WHERE owner_id=$1',[owner]);
      await client.query('DELETE FROM nexo.calendar_oauth_requests WHERE owner_id=$1',[owner]);
    });
  }
}
function hashChallenge(verifier:string) {return createHash('sha256').update(verifier).digest('base64url');}
