import { afterAll,beforeAll,beforeEach,expect,it,vi } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import Fastify from 'fastify';
import { adapter,migrate,seed,ownerA,ownerB } from './helpers/database.js';
import { asUser } from '../src/providers/database.js';
import { CalendarOAuth,TokenCipher,calendarScope } from '../src/calendar/oauth.js';
import { CalendarService } from '../src/calendar/service.js';
import { CalendarError,GoogleHttp } from '../src/calendar/http.js';
import type { OAuthDiagnostic } from '../src/providers/oauth-diagnostics.js';
import { registerCalendarOAuth } from '../src/calendar/routes.js';
import { ConversationEngine } from '../src/assistant/conversation.js';
import { LocalInterpreter } from '../src/assistant/simulator.js';
import type { AssistantContext,Interpretation,LlmPort } from '../src/assistant/contracts.js';
import { readConfig } from '../src/config.js';
import { createCalendar } from '../src/calendar/factory.js';

let db:PGlite;let oauth:CalendarOAuth;let calendar:CalendarService;let a:AssistantContext;let b:AssistantContext;
let remote:Map<string,Record<string,unknown>>;let calls:Array<{url:URL;init:RequestInit;body:Record<string,unknown>}>;
let overrides:((url:URL,init:RequestInit)=>Response|undefined)|undefined;
const options={clientId:'test-client',clientSecret:'fake-client-secret',redirectUri:'http://localhost:3000/oauth/calendar/callback',encryptionKey:Buffer.alloc(32,7).toString('base64')};
const json=(body:unknown,status=200)=>new Response(JSON.stringify(body),{status,headers:{'content-type':'application/json'}});
const full={type:'calendar.create' as const,fields:{title:'Parcial',start:'2026-11-02T10:00:00-03:00',end:'2026-11-02T11:00:00-03:00',priority:'alta',reminders:'7200,60',agentReminders:'7200,60'}};
const message=(id:string,text:string)=>({id,text,kind:'text' as const,receivedAt:new Date()});
const intent=(value:Interpretation):LlmPort=>({interpret:vi.fn(async()=>value)});
const engine=(value:Interpretation|LlmPort)=>new ConversationEngine(adapter(db),'interpret' in value?value:intent(value),calendar,{llmBudgetTokens:100});
const read=(ctx:AssistantContext,type:'calendar.list'|'calendar.availability'|'calendar.get'|'calendar.sync',fields:Record<string,string>={})=>asUser(adapter(db),ctx.userId,c=>calendar.query(c,ctx,{type,fields})).then(out=>typeof out==='string'?out:out.text);
const range={start:'2026-11-02T00:00:00-03:00',end:'2026-11-03T00:00:00-03:00',timezone:'America/Argentina/Cordoba'};
const external=()=>({id:'external1',summary:'Externo',etag:'"v1"',start:{dateTime:full.fields.start},end:{dateTime:full.fields.end},htmlLink:'https://calendar.google.com/calendar/event?eid=fake'});
const fetcher:typeof fetch=async(input,init={})=>{
  const url=new URL(String(input));const body=typeof init.body==='string'&&init.headers&&String((init.headers as Record<string,string>)['content-type'])==='application/json'?JSON.parse(init.body) as Record<string,unknown>:{};
  calls.push({url,init,body});const override=overrides?.(url,init);if(override)return override;
  if(url.hostname==='oauth2.googleapis.com') {
    if(url.pathname==='/revoke')return new Response('',{status:200});
    return json({access_token:'fake-access-A',refresh_token:'fake-refresh-A',token_type:'Bearer',expires_in:3600,scope:calendarScope});
  }
  if((init.headers as Record<string,string>)?.authorization!=='Bearer fake-access-A')return json({},403);
  const id=url.pathname.split('/').at(-1)!;const method=init.method??'GET';
  if(id==='events'&&method==='GET')return json({items:[...remote.values()],nextSyncToken:'sync-1'});
  if(method==='POST') {
    const eventId=String(body.id);if(remote.has(eventId))return json({},409);
    const event={...body,etag:'"v1"',htmlLink:'https://calendar.google.com/calendar/event?eid=fake'};remote.set(eventId,event);return json(event);
  }
  const event=remote.get(decodeURIComponent(id));if(!event)return json({},404);
  if(method==='GET')return json(event);
  if((init.headers as Record<string,string>)['if-match']!==event.etag)return json({},412);
  if(method==='DELETE'){remote.delete(id);return new Response(null,{status:204});}
  const updated={...event,...body,etag:'"v2"'};remote.set(id,updated);return json(updated);
};
beforeAll(async()=>{
  db=new PGlite();await migrate(db);await seed(db);
  await db.exec(`INSERT INTO nexo.usage_budgets(owner_id,metric,unit,limit_amount) SELECT owner_id,'llm_tokens','tokens',100000 FROM (VALUES(NULL::uuid),('${ownerA}'::uuid),('${ownerB}'::uuid)) owners(owner_id)`);
  const rows=(await db.query<{owner_id:string;id:string;identity_id:string}>('INSERT INTO nexo.conversations(owner_id,identity_id) SELECT owner_id,id FROM nexo.channel_identities RETURNING owner_id,id,identity_id')).rows;
  const context=(owner:string)=>({userId:owner,conversationId:rows.find(r=>r.owner_id===owner)!.id,identityId:rows.find(r=>r.owner_id===owner)!.identity_id});a=context(ownerA);b=context(ownerB);
});
beforeEach(async()=>{
  calls=[];remote=new Map();overrides=undefined;
  oauth=new CalendarOAuth(adapter(db),options,new GoogleHttp(fetcher,async()=>{}));calendar=new CalendarService(oauth);
  await db.exec('RESET ROLE; DELETE FROM nexo.calendar_oauth_requests; DELETE FROM nexo.calendar_events; DELETE FROM nexo.calendar_connections; DELETE FROM nexo.assistant_operations; DELETE FROM nexo.assistant_turns; DELETE FROM nexo.usage_reservations; UPDATE nexo.usage_budgets SET allocated_amount=0; SET ROLE nexo_runtime');
  await asUser(adapter(db),ownerA,c=>c.query('INSERT INTO nexo.calendar_connections(owner_id,credentials,expires_at) VALUES($1,$2,$3)',[ownerA,oauth.cipher.encrypt(ownerA,{access:'fake-access-A',refresh:'fake-refresh-A'}),new Date(Date.now()+3600000)]));
});
afterAll(async()=>{await db.close();});

it('creates only after preview/correction/confirmation, retains multiple alarms and priority without colors, duplicate confirmation has one effect',async()=>{
  const service=engine({kind:'draft',draft:full});
  expect(await service.respond(a,message('draft','agendá un parcial'))).toContain('7200,60');expect(remote.size).toBe(0);
  expect(await service.respond(a,message('correction','cambiá el título a Parcial final'))).toContain('Parcial final');
  const result=await service.respond(a,message('confirm','sí'));expect(result).toContain('Creé el evento Parcial final');expect(result).toContain('Avisos del agente por WhatsApp');
  expect(await service.respond(a,message('confirm','sí'))).toBe(result);await service.respond(a,message('confirm-again','sí'));
  expect(calls.filter(c=>c.init.method==='POST')).toHaveLength(1);
  const event=[...remote.values()][0]!;expect(event).not.toHaveProperty('colorId');expect(event).not.toHaveProperty('priority');
  expect(event.reminders).toEqual({useDefault:false,overrides:[{method:'popup',minutes:7200},{method:'popup',minutes:60}]});
  const list=await read(a,'calendar.list',range);expect(list).toContain('Parcial final');expect(list).toContain('Prioridad: alta');
});
it('updates and deletes with previews and If-Match, read sees the actual updated event',async()=>{
  remote.set('external1',external());
  const update=engine({kind:'draft',draft:{type:'calendar.update',fields:{eventId:'external1',title:'Nuevo título'}}});
  const preview=await update.respond(a,message('draft','cambiá el evento'));expect(preview).toContain('Externo');expect(preview).not.toContain('_etag');
  expect(calls.some(c=>c.init.method==='PATCH')).toBe(false);
  expect(await update.respond(a,message('yes','sí'))).toContain('Actualicé');expect(await read(a,'calendar.get',{eventId:'external1'})).toContain('Nuevo título');
  const del=engine({kind:'draft',draft:{type:'calendar.delete',fields:{eventId:'external1'}}});
  expect(await del.respond(a,message('delete','borrá ese evento'))).toContain('Nuevo título');expect(remote.size).toBe(1);
  expect(await del.respond(a,message('delete-yes','sí'))).toContain('Eliminé');expect(remote.size).toBe(0);
  expect(await read(a,'calendar.get',{eventId:'external1'})).toContain('ya no existe');
});
it('rejects an external change after preview without overwriting and leaves no automatic retry',async()=>{
  remote.set('external1',external());const service=engine({kind:'draft',draft:{type:'calendar.update',fields:{eventId:'external1',title:'Bot'}}});
  await service.respond(a,message('draft','editá'));remote.set('external1',{...external(),summary:'Editado afuera',etag:'"external-v2"'});
  expect(await service.respond(a,message('stale-correction','cambiá el título a Otro título'))).toContain('cambió desde la vista previa');
  expect(await service.respond(a,message('yes','sí'))).toContain('cambió desde la vista previa');
  await service.respond(a,message('again','sí'));expect(remote.get('external1')!.summary).toBe('Editado afuera');expect(calls.filter(c=>c.init.method==='PATCH')).toHaveLength(1);
});
it('fails closed when event disappears and when switching account between preview and confirmation',async()=>{
  remote.set('external1',external());const service=engine({kind:'draft',draft:{type:'calendar.delete',fields:{eventId:'external1'}}});
  await service.respond(a,message('draft','eliminá'));remote.clear();expect(await service.respond(a,message('yes','sí'))).toContain('ya no existe');
  const create=engine({kind:'draft',draft:full});await create.respond(a,message('create','agendá'));
  await asUser(adapter(db),ownerA,c=>c.query('UPDATE nexo.calendar_connections SET generation=gen_random_uuid() WHERE owner_id=$1',[ownerA]));
  expect(await create.respond(a,message('create-yes','sí'))).toContain('cambió desde la vista previa');expect(remote.size).toBe(0);
});
it('never reissues an ambiguous write after timeout; no false success',async()=>{
  const service=engine({kind:'draft',draft:full});await service.respond(a,message('draft','agendá'));
  const failed=vi.fn();overrides=(_url,init)=>{if(init.method==='POST'){failed();throw new TypeError('network');}return undefined;};
  expect(await service.respond(a,message('yes','sí'))).toContain('no pudo verificar');
  await service.respond(a,message('yes','sí'));await service.respond(a,message('again','sí'));expect(failed).toHaveBeenCalledTimes(1);
});
it('reconciles a duplicate stable external ID only when its private operation marker matches',async()=>{
  const service=engine({kind:'draft',draft:full});await service.respond(a,message('draft','agendá'));
  overrides=(_url,init)=>{if(init.method==='POST'){
    const body=JSON.parse(String(init.body)) as Record<string,unknown>;remote.set(String(body.id),{...body,etag:'"v1"'});return json({},409);
  }return undefined;};
  expect(await service.respond(a,message('yes','sí'))).toContain('Creé');expect(remote.size).toBe(1);
});
it('supports date-only events, exclusive end, personal timezone and full-day unavailability',async()=>{
  const service=engine({kind:'draft',draft:{type:'calendar.create',fields:{title:'Feriado',start:'2026-11-02',end:'2026-11-03',allDay:'true'}}});
  expect(await service.respond(a,message('draft','día completo'))).toContain('Día completo');expect(await service.respond(a,message('yes','sí'))).toContain('Creé');
  expect([...remote.values()][0]!.start).toEqual({date:'2026-11-02'});
  expect(await read(a,'calendar.availability',range)).toBe('No hay disponibilidad en ese intervalo.');
});
it('computes merged availability, ignores transparent/cancelled events and shows local time',async()=>{
  remote.set('external1',external());remote.set('transparent',{...external(),id:'transparent',transparency:'transparent',start:{dateTime:'2026-11-02T11:00:00-03:00'},end:{dateTime:'2026-11-02T12:00:00-03:00'}});
  const text=await read(a,'calendar.availability',{...range,start:'2026-11-02T09:00:00-03:00',end:'2026-11-02T12:00:00-03:00'});
  expect(text).toContain('9:00');expect(text).toContain('10:00');expect(text).toContain('11:00');expect(text).toContain('12:00');
});
it('uses the user timezone and server now for relative dates through the existing interpreter',async()=>{
  const service=new ConversationEngine(adapter(db),new LocalInterpreter(),calendar,{now:()=>new Date('2026-11-01T02:30:00Z'),llmBudgetTokens:100});
  const preview=await service.respond(a,message('relative','agendá reunión "Equipo" mañana a las 10 por 1 hora'));
  expect(preview).toContain('01/11/2026');expect(preview).toContain('10:00');expect(remote.size).toBe(0);
});
it('validates dates, order, reminders and keeps model-provided internal metadata out',async()=>{
  const cases:Record<string,Record<string,string>>={badDate:{start:'2026-02-30T10:00:00-03:00'},badAlarm:{reminders:'-1'},badPriority:{priority:'urgent'},badInternal:{_generation:'forged'},badOrder:{end:'2026-11-01T10:00:00-03:00'}};
  for(const [id,fields] of Object.entries(cases)) {
    const service=engine({kind:'draft',draft:{...full,fields:{...full.fields,...fields}}});await service.respond(a,message(id,'agendá'));await service.respond(a,message(id+'yes','sí'));
  }
  expect(remote.size).toBe(0);
});
it('reads through the conversation engine without confirmation and refuses unconnected users',async()=>{
  remote.set('external1',external());const service=engine({kind:'query',query:{type:'calendar.list',fields:range}});
  expect(await service.respond(a,message('read','qué tengo mañana'))).toContain('Externo');expect(await service.respond(b,message('read','qué tengo mañana'))).toContain('Conectá tu cuenta');
  expect(calls.every(c=>c.init.method==='GET')).toBe(true);
  expect(await asUser(adapter(db),ownerB,c=>c.query('SELECT * FROM nexo.calendar_connections WHERE owner_id=$1',[ownerA]))).toEqual({rows:[]});
  const events=await asUser(adapter(db),ownerB,c=>c.query('SELECT * FROM nexo.calendar_events'));expect(events.rows).toHaveLength(0);
});
it('refreshes expired tokens once and returns a safe reconnection error for invalid_grant',async()=>{
  await asUser(adapter(db),ownerA,c=>c.query('UPDATE nexo.calendar_connections SET expires_at=now() WHERE owner_id=$1',[ownerA]));
  await read(a,'calendar.list',range);await read(a,'calendar.list',range);
  expect(calls.filter(c=>c.url.pathname==='/token')).toHaveLength(1);
  await asUser(adapter(db),ownerA,c=>c.query('UPDATE nexo.calendar_connections SET expires_at=now() WHERE owner_id=$1',[ownerA]));
  overrides=url=>url.pathname==='/token'?json({error:'invalid_grant'},400):undefined;
  expect(await read(a,'calendar.list',range)).toContain('Volvé a conectar');
});
it('synchronizes external updates and deletions, paginates, preserves priority and recovers 410',async()=>{
  remote.set('external1',external());await read(a,'calendar.sync');
  await asUser(adapter(db),ownerA,c=>c.query("UPDATE nexo.calendar_events SET priority='alta' WHERE owner_id=$1",[ownerA]));
  let recovered=false;
  overrides=url=>{
    if(url.searchParams.has('syncToken'))return json({},410);
    recovered=true;
    if(!url.searchParams.has('pageToken'))return json({items:[{...external(),summary:'Cambio externo',etag:'"v3"'}],nextPageToken:'page2'});
    return json({items:[{id:'deleted1',status:'cancelled'}],nextSyncToken:'sync-2'});
  };
  expect(await read(a,'calendar.sync')).toContain('2 cambios');expect(recovered).toBe(true);
  const rows=await asUser(adapter(db),ownerA,c=>c.query('SELECT * FROM nexo.calendar_events WHERE owner_id=$1 AND event_id=$2',[ownerA,'external1']));
  expect(rows.rows[0]!.priority).toBe('alta');expect((rows.rows[0]!.event as Record<string,unknown>).summary).toBe('Cambio externo');
  expect(calls.filter(c=>c.url.searchParams.has('pageToken'))).toHaveLength(1);
});
it('does not advance sync cursor or report free availability after a partial page failure',async()=>{
  await read(a,'calendar.sync');
  overrides=url=>url.searchParams.has('pageToken')?json({},403):json({items:[external()],nextPageToken:'page2'});
  expect(await read(a,'calendar.sync')).toContain('rechazó el permiso');expect(await read(a,'calendar.availability',range)).toContain('rechazó el permiso');
  const row=await asUser(adapter(db),ownerA,c=>c.query('SELECT sync_token FROM nexo.calendar_connections WHERE owner_id=$1',[ownerA]));expect(row.rows[0]!.sync_token).toBe('sync-1');
});
it('encrypts tokens with owner binding and random nonces; malformed/copied ciphertext cannot cross users',()=>{
  const cipher=new TokenCipher(options.encryptionKey),encrypted=cipher.encrypt(ownerA,{refresh:'fake-secret'});
  expect(encrypted).not.toContain('fake-secret');expect(encrypted).not.toBe(cipher.encrypt(ownerA,{refresh:'fake-secret'}));
  expect(cipher.decrypt(ownerA,encrypted)).toEqual({refresh:'fake-secret'});expect(()=>cipher.decrypt(ownerB,encrypted)).toThrow('reconnect');expect(()=>cipher.decrypt(ownerA,encrypted.slice(2))).toThrow();
});
it('binds OAuth consent to ticket owner + browser, uses PKCE, minimal scope, one-use state and no token response',async()=>{
  const app=Fastify({logger:false});registerCalendarOAuth(app,oauth);
  const ticket=await oauth.issueTicket(ownerB);
  const start=await app.inject({method:'GET',url:'/oauth/calendar/start?ticket='+ticket});expect(start.statusCode).toBe(302);
  const location=new URL(start.headers.location!);expect(location.searchParams.get('scope')).toBe(calendarScope);expect(location.searchParams.get('code_challenge_method')).toBe('S256');
  expect(start.headers['cache-control']).toBe('no-store');expect(String(start.headers['set-cookie'])).toContain('HttpOnly');
  expect((await app.inject({url:'/oauth/calendar/start?ticket='+ticket})).statusCode).toBe(400);
  const callback='/oauth/calendar/callback?state='+location.searchParams.get('state')+'&code=fake-auth-code';
  expect((await app.inject({url:callback,headers:{cookie:'nexo_calendar=wrong'}})).statusCode).toBe(400);
  const cookie=String(start.headers['set-cookie']).split(';')[0]!;
  const result=await app.inject({url:callback,headers:{cookie}});expect(result.statusCode).toBe(200);expect(result.body).not.toContain('fake-access');
  expect((await app.inject({url:callback,headers:{cookie}})).statusCode).toBe(400);
  const rows=await asUser(adapter(db),ownerB,c=>c.query('SELECT credentials FROM nexo.calendar_connections WHERE owner_id=$1',[ownerB]));expect(rows.rows).toHaveLength(1);expect(String(rows.rows[0]!.credentials)).not.toContain('fake-refresh');
  await app.close();
});
it('rejects expired ticket/state, denied consent and insufficient scopes without installing credentials',async()=>{
  const ticket=await oauth.issueTicket(ownerB);await asUser(adapter(db),ownerB,c=>c.query("UPDATE nexo.calendar_oauth_requests SET expires_at=now()-interval '1 minute' WHERE owner_id=$1",[ownerB]));
  await expect(oauth.start(ticket)).rejects.toThrow('invalid');
  const start=await oauth.start(await oauth.issueTicket(ownerB));const state=new URL(start.url).searchParams.get('state')!;
  await expect(oauth.callback(state,start.browser,undefined,true)).rejects.toThrow('permission');
  const next=await oauth.start(await oauth.issueTicket(ownerB));overrides=url=>url.pathname==='/token'?json({access_token:'fake',refresh_token:'fake',expires_in:3600,token_type:'Bearer',scope:'wrong-scope'}):undefined;
  await expect(oauth.callback(new URL(next.url).searchParams.get('state')!,next.browser,'fake-code')).rejects.toThrow('permission');
  expect((await asUser(adapter(db),ownerB,c=>c.query('SELECT * FROM nexo.calendar_connections'))).rows).toHaveLength(0);
});
it('revokes authorization and erases local token/cache/state only for the requested owner',async()=>{
  remote.set('external1',external());await read(a,'calendar.sync');await oauth.issueTicket(ownerA);
  await oauth.revoke(ownerA);expect(calls.some(c=>c.url.pathname==='/revoke')).toBe(true);expect(await read(a,'calendar.list',range)).toContain('Conectá');
  expect((await asUser(adapter(db),ownerA,c=>c.query('SELECT * FROM nexo.calendar_events'))).rows).toHaveLength(0);
});
it('bounded retry applies only to reads, secrets/provider bodies never reach errors',async()=>{
  const fetch=vi.fn(async()=>json({secret:'fake-secret-provider-body'},429));const sleep=vi.fn(async()=>{});const http=new GoogleHttp(fetch,sleep);
  await expect(http.request('https://www.googleapis.com/calendar/v3/test',{},true)).rejects.toEqual(new CalendarError('rate_limit',429));expect(fetch).toHaveBeenCalledTimes(3);expect(sleep).toHaveBeenCalledTimes(2);
  fetch.mockClear();await expect(http.request('https://www.googleapis.com/calendar/v3/test',{method:'POST'})).rejects.toThrow('rate_limit');expect(fetch).toHaveBeenCalledTimes(1);
  const quota=vi.fn(async()=>json({error:{errors:[{reason:'userRateLimitExceeded'}]}},403));
  await expect(new GoogleHttp(quota,async()=>{}).request('https://www.googleapis.com/calendar/v3/test',{},true)).rejects.toThrow('rate_limit');expect(quota).toHaveBeenCalledTimes(3);
});
it('changes priority locally, clears alarms and refuses cross-user confirmation',async()=>{
  remote.set('external1',external());const service=engine({kind:'draft',draft:{type:'calendar.update',fields:{eventId:'external1',priority:'baja',agentReminders:''}}});
  await service.respond(a,message('priority','prioridad baja'));
  expect(await service.respond(b,message('foreign-confirm','sí'))).toContain('nada pendiente');
  expect(await service.respond(a,message('priority-yes','sí'))).toContain('Actualicé');expect(calls.filter(c=>c.init.method==='PATCH')).toHaveLength(0);
  expect(await read(a,'calendar.get',{eventId:'external1'})).toContain('Prioridad: baja');
  const clear=engine({kind:'draft',draft:{type:'calendar.update',fields:{eventId:'external1',reminders:''}}});
  await clear.respond(a,message('clear','sin alarmas'));await clear.respond(a,message('clear-yes','sí'));
  expect(remote.get('external1')!.reminders).toEqual({useDefault:false,overrides:[]});
});
it('expires callback state and rejects replay even with the original browser cookie',async()=>{
  const start=await oauth.start(await oauth.issueTicket(ownerB));
  await asUser(adapter(db),ownerB,c=>c.query("UPDATE nexo.calendar_oauth_requests SET expires_at=now()-interval '1 minute' WHERE owner_id=$1",[ownerB]));
  await expect(oauth.callback(new URL(start.url).searchParams.get('state')!,start.browser,'fake-code')).rejects.toThrow('invalid');
  expect(calls).toHaveLength(0);
});
it('is disabled by default, validates OAuth config and rejects insecure non-loopback callbacks',()=>{
  const config=readConfig({DATABASE_URL:'postgres://localhost/nexo'});expect(createCalendar(adapter(db),config)).toBeUndefined();
  expect(()=>readConfig({DATABASE_URL:'postgres://localhost/nexo',CALENDAR_ENABLED:'true'})).toThrow('credentials required');
  expect(()=>readConfig({DATABASE_URL:'postgres://localhost/nexo',GOOGLE_CALENDAR_REDIRECT_URI:'http://example.com/oauth/calendar/callback'})).toThrow('Invalid configuration');
});
it('links only the configured Google account, revoking any other grant',async()=>{
  const seen:OAuthDiagnostic[]=[];
  const strict=new CalendarOAuth(adapter(db),{...options,expectedEmail:'Owner@Example.com',diagnostics:d=>seen.push(d)},new GoogleHttp(fetcher,async()=>{}));
  const attempt=async(userinfo:unknown,tokenExtra:Record<string,unknown>={})=>{
    overrides=url=>url.pathname==='/oauth2/v3/userinfo'?json(userinfo):url.pathname==='/token'?json({access_token:'fake-access-A',refresh_token:'fake-refresh-A',token_type:'Bearer',expires_in:3600,scope:`openid https://www.googleapis.com/auth/userinfo.email ${calendarScope}`,...tokenExtra}):undefined;
    const start=await strict.start(await strict.issueTicket(ownerB));
    expect(new URL(start.url).searchParams.get('scope')).toBe(`${calendarScope} openid email`);
    return strict.callback(new URL(start.url).searchParams.get('state')!,start.browser,'fake-code');
  };
  await expect(attempt({email:'intruder@example.com',email_verified:true})).rejects.toThrow('permission');
  expect(calls.some(c=>c.url.pathname==='/revoke')).toBe(true);
  await expect(attempt({email:'owner@example.com',email_verified:false})).rejects.toThrow('permission');
  await expect(attempt({sub:'no-email'})).rejects.toThrow('permission');
  expect((await asUser(adapter(db),ownerB,c=>c.query('SELECT * FROM nexo.calendar_connections'))).rows).toHaveLength(0);
  await attempt({email:'owner@example.com',email_verified:true},{refresh_token_expires_in:604799});
  expect((await asUser(adapter(db),ownerB,c=>c.query('SELECT * FROM nexo.calendar_connections'))).rows).toHaveLength(1);
  expect(seen).toEqual([{provider:'calendar',account:'primary',event:'connected',refreshTokenExpiresIn:604799}]);
});
it('records refresh diagnostics without tokens and requires the account address in production',async()=>{
  const seen:OAuthDiagnostic[]=[];
  const diag=new CalendarOAuth(adapter(db),{...options,diagnostics:d=>seen.push(d)},new GoogleHttp(fetcher,async()=>{}));
  await asUser(adapter(db),ownerA,c=>c.query('UPDATE nexo.calendar_connections SET expires_at=now() WHERE owner_id=$1',[ownerA]));
  await asUser(adapter(db),ownerA,c=>diag.connection(c,ownerA));
  await asUser(adapter(db),ownerA,c=>c.query('UPDATE nexo.calendar_connections SET expires_at=now() WHERE owner_id=$1',[ownerA]));
  overrides=url=>url.pathname==='/token'?json({error:'invalid_grant'},400):undefined;
  await expect(asUser(adapter(db),ownerA,c=>diag.connection(c,ownerA))).rejects.toThrow('reconnect');
  expect(seen).toEqual([{provider:'calendar',account:'primary',event:'refreshed',refreshTokenExpiresIn:null},{provider:'calendar',account:'primary',event:'refresh_failed',refreshTokenExpiresIn:null,status:400}]);
  expect(JSON.stringify(seen)).not.toMatch(/fake|@/);
  const prod={DATABASE_URL:'postgres://localhost/nexo',NODE_ENV:'production',CALENDAR_ENABLED:'true',GOOGLE_CALENDAR_CLIENT_ID:'id',GOOGLE_CALENDAR_CLIENT_SECRET:'secret',GOOGLE_CALENDAR_REDIRECT_URI:'https://nexo.example.com/oauth/calendar/callback',GOOGLE_CALENDAR_ENCRYPTION_KEY:options.encryptionKey};
  expect(()=>readConfig(prod)).toThrow('Calendar account address required');
  expect(readConfig({...prod,GOOGLE_CALENDAR_EMAIL:'owner@example.com'}).GOOGLE_CALENDAR_EMAIL).toBe('owner@example.com');
});
it('a verified same-account reconnect keeps local priority and resyncs from scratch',async()=>{
  const strict=new CalendarOAuth(adapter(db),{...options,expectedEmail:'owner@example.com'},new GoogleHttp(fetcher,async()=>{}));
  await asUser(adapter(db),ownerA,c=>c.query("INSERT INTO nexo.calendar_events(owner_id,event_id,event,priority) VALUES($1,'external1',$2,'alta')",[ownerA,JSON.stringify(external())]));
  await asUser(adapter(db),ownerA,c=>c.query("UPDATE nexo.calendar_connections SET sync_token='old' WHERE owner_id=$1",[ownerA]));
  overrides=url=>url.pathname==='/oauth2/v3/userinfo'?json({email:'owner@example.com',email_verified:true}):undefined;
  const start=await strict.start(await strict.issueTicket(ownerA));
  await strict.callback(new URL(start.url).searchParams.get('state')!,start.browser,'fake-code');
  const row=(await asUser(adapter(db),ownerA,c=>c.query("SELECT e.priority,c.sync_token FROM nexo.calendar_events e JOIN nexo.calendar_connections c USING(owner_id) WHERE e.owner_id=$1 AND e.event_id='external1'",[ownerA]))).rows[0];
  expect(row).toEqual({priority:'alta',sync_token:null});
});
it('lists up to 30 events readably, counts the rest and keeps IDs only in history',async()=>{
  for(let i=0;i<33;i++)remote.set(`bulk${i}`,{...external(),id:`bulk${i}`,summary:`Evento ${i}`,etag:`"b${i}"`});
  const out=await asUser(adapter(db),a.userId,c=>calendar.query(c,a,{type:'calendar.list',fields:range}));
  if(typeof out==='string')throw new Error('expected text and stored history');
  expect(out.text).toContain('…y ');expect(out.text).not.toContain('bulk0');expect(out.text).not.toContain('ID:');
  expect(out.text.split('\n').filter(l=>l.startsWith('- '))).toHaveLength(30);
  expect(out.text).toMatch(/^- [A-ZÁÉÍÓÚ][a-záéíóú]+ \d{2}\/\d{2}, /);
  expect(out.stored).toContain('[ref evento: bulk');
});
