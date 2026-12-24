import { createHash,randomBytes } from 'node:crypto';
import { z } from 'zod';
import { asUser,type Database,type Queryable } from '../providers/database.js';
import { TokenCipher } from '../calendar/oauth.js';
import { CalendarError,GoogleHttp } from '../calendar/http.js';
import { noOAuthDiagnostics,type OAuthDiagnosticSink } from '../providers/oauth-diagnostics.js';

export type GmailAccount='personal'|'university';
export const gmailReadScope='https://www.googleapis.com/auth/gmail.readonly';
export const gmailSendScope='https://www.googleapis.com/auth/gmail.send';
const hash=(value:string)=>createHash('sha256').update(value).digest('hex');
const secret=()=>randomBytes(32).toString('base64url');
const tokenSchema=z.object({access_token:z.string().min(1),refresh_token:z.string().min(1).optional(),expires_in:z.number().int().positive(),scope:z.string().optional(),refresh_token_expires_in:z.number().int().nonnegative().optional()});
export interface GmailOAuthOptions {clientId:string;clientSecret:string;redirectUri:string;encryptionKey:string;uccDomain:string;personalEmail?:string;uccEmail?:string;diagnostics?:OAuthDiagnosticSink}

export class GmailOAuth {
  readonly cipher:TokenCipher;
  constructor(readonly db:Database,readonly options:GmailOAuthOptions,readonly http=new GoogleHttp(),private now=()=>new Date()) {this.cipher=new TokenCipher(options.encryptionKey);}
  private aad(owner:string,account:GmailAccount) {return `${owner}:gmail:${account}`;}
  async issueTicket(owner:string,account:GmailAccount):Promise<string> {
    const ticket=secret();
    await asUser(this.db,owner,async client=>{
      await client.query('DELETE FROM nexo.gmail_oauth_requests WHERE owner_id=$1 AND account=$2',[owner,account]);
      await client.query('INSERT INTO nexo.gmail_oauth_requests(owner_id,account,ticket_hash,expires_at) VALUES($1,$2,$3,$4)',[owner,account,hash(ticket),new Date(this.now().getTime()+600000)]);
    });return ticket;
  }
  async start(ticket:string):Promise<{url:string;browser:string}> {
    if(!/^[\w-]{43}$/.test(ticket))throw new CalendarError('invalid');
    const owner=String((await this.db.query('SELECT nexo.gmail_oauth_owner($1,false) AS owner',[hash(ticket)])).rows[0]?.owner??'');
    if(!owner)throw new CalendarError('invalid');
    const state=secret(),browser=secret(),verifier=secret();
    const account=await asUser(this.db,owner,async client=>{
      const row=(await client.query(`UPDATE nexo.gmail_oauth_requests SET ticket_hash=NULL,state_hash=$2,browser_hash=$3,verifier=$4
        WHERE owner_id=$1 AND ticket_hash=$5 AND expires_at>$6 RETURNING account`,[owner,hash(state),hash(browser),this.cipher.encrypt(owner,verifier),hash(ticket),this.now()])).rows[0];
      if(!row)throw new CalendarError('invalid');return String(row.account) as GmailAccount;
    });
    const url=new URL('https://accounts.google.com/o/oauth2/v2/auth');
    url.search=new URLSearchParams({client_id:this.options.clientId,redirect_uri:this.options.redirectUri,response_type:'code',scope:[gmailReadScope,...(account==='personal'?[gmailSendScope]:[])].join(' '),access_type:'offline',prompt:'consent select_account',state,code_challenge:createHash('sha256').update(verifier).digest('base64url'),code_challenge_method:'S256'}).toString();
    return {url:url.toString(),browser};
  }
  private exchange(fields:Record<string,string>) {
    return this.http.request('https://oauth2.googleapis.com/token',{method:'POST',headers:{'content-type':'application/x-www-form-urlencoded'},body:new URLSearchParams({...fields,client_id:this.options.clientId,client_secret:this.options.clientSecret})});
  }
  async callback(state:string,browser:string,code?:string,denied=false):Promise<void> {
    if(!/^[\w-]{43}$/.test(state)||!/^[\w-]{43}$/.test(browser)||(!denied&&(!code||code.length>4096)))throw new CalendarError('invalid');
    const owner=String((await this.db.query('SELECT nexo.gmail_oauth_owner($1,true) AS owner',[hash(state)])).rows[0]?.owner??'');
    if(!owner)throw new CalendarError('invalid');
    const request=await asUser(this.db,owner,async client=>{
      const row=(await client.query(`DELETE FROM nexo.gmail_oauth_requests WHERE owner_id=$1 AND state_hash=$2 AND browser_hash=$3 AND expires_at>$4 RETURNING account,verifier`,[owner,hash(state),hash(browser),this.now()])).rows[0];
      if(!row)throw new CalendarError('invalid');return {account:String(row.account) as GmailAccount,verifier:this.cipher.decrypt<string>(owner,String(row.verifier))};
    });
    if(denied)throw new CalendarError('permission');
    const token=tokenSchema.parse(await this.exchange({grant_type:'authorization_code',code:code!,redirect_uri:this.options.redirectUri,code_verifier:request.verifier}));
    const scopes=new Set(token.scope?.split(' ')??[]);
    const allowed=request.account==='personal'?new Set([gmailReadScope,gmailSendScope]):new Set([gmailReadScope]);
    if(!token.refresh_token||!scopes.has(gmailReadScope)||request.account==='personal'&&!scopes.has(gmailSendScope)||[...scopes].some(s=>!allowed.has(s)))throw new CalendarError('permission');
    const profile=z.object({emailAddress:z.email()}).parse(await this.http.request('https://gmail.googleapis.com/gmail/v1/users/me/profile',{headers:{authorization:`Bearer ${token.access_token}`}}));
    if(request.account==='university'&&!profile.emailAddress.toLowerCase().endsWith(`@${this.options.uccDomain.toLowerCase()}`))throw new CalendarError('permission');
    const expected=request.account==='personal'?this.options.personalEmail:this.options.uccEmail;
    if(expected&&profile.emailAddress.toLowerCase()!==expected.toLowerCase())throw new CalendarError('permission');
    await asUser(this.db,owner,async client=>{
      await client.query('DELETE FROM nexo.gmail_alerts WHERE owner_id=$1 AND account=$2',[owner,request.account]);
      await client.query(`INSERT INTO nexo.gmail_connections(owner_id,account,email,credentials,expires_at) VALUES($1,$2,$3,$4,$5)
        ON CONFLICT(owner_id,account) DO UPDATE SET email=excluded.email,credentials=excluded.credentials,expires_at=excluded.expires_at,generation=gen_random_uuid(),review_history_id=NULL,reviewed_at=NULL`,
      [owner,request.account,profile.emailAddress,this.cipher.encrypt(this.aad(owner,request.account),{access:token.access_token,refresh:token.refresh_token}),new Date(this.now().getTime()+token.expires_in*1000)]);
    });
    this.diagnostics({provider:'gmail',account:request.account,event:'connected',refreshTokenExpiresIn:token.refresh_token_expires_in??null});
  }
  private get diagnostics():OAuthDiagnosticSink {return this.options.diagnostics??noOAuthDiagnostics;}
  async connection(client:Queryable,owner:string,account:GmailAccount):Promise<{access:string;email:string;generation:string}> {
    const row=(await client.query('SELECT * FROM nexo.gmail_connections WHERE owner_id=$1 AND account=$2 FOR UPDATE',[owner,account])).rows[0];
    if(!row)throw new CalendarError('not_connected');
    let data=this.cipher.decrypt<{access:string;refresh:string}>(this.aad(owner,account),String(row.credentials));
    if(new Date(String(row.expires_at)).getTime()<=this.now().getTime()+60000) {
      let token:z.infer<typeof tokenSchema>;
      try {token=tokenSchema.parse(await this.exchange({grant_type:'refresh_token',refresh_token:data.refresh}));}
      catch(error) {
        if(error instanceof CalendarError)this.diagnostics({provider:'gmail',account,event:'refresh_failed',refreshTokenExpiresIn:null,status:error.status});
        if(error instanceof CalendarError&&[400,401].includes(error.status))throw new CalendarError('reconnect');throw error;
      }
      this.diagnostics({provider:'gmail',account,event:'refreshed',refreshTokenExpiresIn:token.refresh_token_expires_in??null});
      data={access:token.access_token,refresh:token.refresh_token??data.refresh};
      await client.query('UPDATE nexo.gmail_connections SET credentials=$3,expires_at=$4 WHERE owner_id=$1 AND account=$2',[owner,account,this.cipher.encrypt(this.aad(owner,account),data),new Date(this.now().getTime()+token.expires_in*1000)]);
    }
    return {access:data.access,email:String(row.email),generation:String(row.generation)};
  }
  async revoke(owner:string,account:GmailAccount):Promise<void> {
    await asUser(this.db,owner,async client=>{
      const row=(await client.query('SELECT credentials FROM nexo.gmail_connections WHERE owner_id=$1 AND account=$2 FOR UPDATE',[owner,account])).rows[0];
      if(row) {
        const token=this.cipher.decrypt<{refresh:string}>(this.aad(owner,account),String(row.credentials));
        try {await this.http.request('https://oauth2.googleapis.com/revoke',{method:'POST',headers:{'content-type':'application/x-www-form-urlencoded'},body:new URLSearchParams({token:token.refresh})});}
        catch(error) {if(!(error instanceof CalendarError&&error.status===400))throw error;}
      }
      await client.query('DELETE FROM nexo.gmail_connections WHERE owner_id=$1 AND account=$2',[owner,account]);
      await client.query('DELETE FROM nexo.gmail_alerts WHERE owner_id=$1 AND account=$2',[owner,account]);
      await client.query('DELETE FROM nexo.gmail_oauth_requests WHERE owner_id=$1 AND account=$2',[owner,account]);
    });
  }
}
