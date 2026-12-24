import { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { afterEach,beforeEach,describe,expect,it } from 'vitest';
import { adapter,migrate,ownerA,seed } from './helpers/database.js';
import { transportConfig } from './helpers/transport.js';
import { TokenCipher } from '../src/calendar/oauth.js';
import { buildApp } from '../src/routes/app.js';
import { EventRepository } from '../src/repositories/events.js';
import { ConversationEngine } from '../src/assistant/conversation.js';
import type { LlmPort } from '../src/assistant/contracts.js';
import { readConfig } from '../src/config.js';

/** Stage 9 · T-027: regressions for the security controls the audit found without a direct test. See docs/stage9-security.md. */
let db:PGlite;
beforeEach(async()=>{db=new PGlite();await migrate(db);await seed(db);});
afterEach(async()=>{await db.close();});

describe('administrative tables with RLS enabled but not forced (audit T-025)',()=>{
  // Not forced only exempts the table owner; the runtime role is not the owner, so its grants and policies apply.
  const tables=['users','invitations','audit_events','channel_connections','ownership_backfills','send_budgets','usage_budgets','usage_reservations'];
  async function asRuntime(sql:string):Promise<'ok'|'denied'> {
    await db.exec('BEGIN');await db.exec('SET LOCAL ROLE nexo_runtime');
    try {await db.exec(sql);return 'ok';} catch {return 'denied';} finally {await db.exec('ROLLBACK');}
  }
  for(const table of tables) it(`nexo_runtime has no INSERT, UPDATE or DELETE privilege on nexo.${table}`,async()=>{
    const privileges=(await db.query<{ins:boolean;upd:boolean;del:boolean}>(
      `SELECT has_table_privilege('nexo_runtime','nexo.${table}','INSERT') ins,has_table_privilege('nexo_runtime','nexo.${table}','UPDATE') upd,has_table_privilege('nexo_runtime','nexo.${table}','DELETE') del`)).rows[0];
    expect(privileges).toEqual({ins:false,upd:false,del:false});
    // And the statement itself fails for lack of privilege (not for a constraint).
    await db.exec('BEGIN');await db.exec('SET LOCAL ROLE nexo_runtime');
    try {await db.exec(`DELETE FROM nexo.${table}`);throw new Error('allowed');}
    catch(error) {expect(String((error as Error).message)).toMatch(/permission denied/);}
    finally {await db.exec('ROLLBACK');}
  });
  it('nexo_runtime cannot read invitations, audit events, ownership manifests or transport budgets',async()=>{
    for(const table of ['invitations','audit_events','ownership_backfills','send_budgets'])
      expect(await asRuntime(`SELECT count(*) FROM nexo.${table}`)).toBe('denied');
  });
  it('the runtime login role used by Render is neither superuser nor BYPASSRLS, and the app roles cannot log in',async()=>{
    const roles=(await db.query<{rolname:string;rolsuper:boolean;rolbypassrls:boolean;rolcanlogin:boolean}>(
      "SELECT rolname,rolsuper,rolbypassrls,rolcanlogin FROM pg_roles WHERE rolname IN ('nexo_runtime','nexo_router','nexo_meter','nexo_operator','nexo_migrator')")).rows;
    expect(roles.length).toBe(5);
    for(const r of roles)expect({rolname:r.rolname,rolsuper:r.rolsuper,rolbypassrls:r.rolbypassrls,rolcanlogin:r.rolcanlogin}).toEqual({rolname:r.rolname,rolsuper:false,rolbypassrls:false,rolcanlogin:false});
  });
});

describe('tokens encrypted at rest (AES-256-GCM, one key per service, bound to the owner)',()=>{
  const key=()=>randomBytes(32).toString('base64');
  it('the stored value never contains the token, is random per write and only decrypts with the same key and owner',()=>{
    const calendar=new TokenCipher(key()),gmail=new TokenCipher(key()),notes=new TokenCipher(key());
    const token={access:'ya29.secret-access-token-value',refresh:'1//secret-refresh-token-value'};
    const stored=calendar.encrypt(ownerA,token);
    expect(stored).not.toContain('secret-access');expect(stored).not.toContain('secret-refresh');
    expect(Buffer.from(stored,'base64').toString('latin1')).not.toContain('secret');
    expect(calendar.encrypt(ownerA,token)).not.toBe(stored);
    expect(calendar.decrypt(ownerA,stored)).toEqual(token);
    expect(()=>gmail.decrypt(ownerA,stored)).toThrow();
    expect(()=>notes.decrypt(ownerA,stored)).toThrow();
    expect(()=>calendar.decrypt('00000000-0000-4000-8000-000000000099',stored)).toThrow();
  });
  it('a key that is not 32 bytes is refused at startup',()=>{
    expect(()=>new TokenCipher(randomBytes(16).toString('base64'))).toThrow();
  });
});

describe('wake endpoint and transport headers',()=>{
  it('compares the wake secret in constant time over fixed-length digests',()=>{
    const source=readFileSync(new URL('../src/automations/routes.ts',import.meta.url),'utf8');
    expect(source).toMatch(/createHash\('sha256'\)\.update\(secret\)\.digest\(\)/);
    expect(source).toMatch(/timingSafeEqual\(given,expected\)/);
  });
  it('sends HSTS in production and not in development',async()=>{
    const repo=new EventRepository(adapter(db));
    const prod=buildApp(readConfig({...Object.fromEntries(Object.entries(transportConfig).map(([k,v])=>[k,v===undefined?undefined:String(v)])),NODE_ENV:'production'} as Record<string,string>),repo,false);
    const res=await prod.inject({method:'GET',url:'/health'});
    expect(res.statusCode).toBe(200);
    expect(res.headers['strict-transport-security']).toBe('max-age=31536000; includeSubDomains');
    const dev=buildApp(transportConfig,repo,false);
    expect((await dev.inject({method:'GET',url:'/health'})).headers['strict-transport-security']).toBeUndefined();
  });
});

describe('input validation',()=>{
  it('rejects a message longer than 4,000 characters before any model call',async()=>{
    let called=false;
    const engine=new ConversationEngine(adapter(db),{interpret:async()=>{called=true;return {kind:'reply',text:'x'};}} as LlmPort);
    const ctx={userId:ownerA,conversationId:'00000000-0000-4000-8000-0000000000c1',identityId:'00000000-0000-4000-8000-0000000000d1'};
    await expect(engine.respond(ctx,{id:'long-1',text:'a'.repeat(4001),kind:'text',receivedAt:new Date()})).rejects.toThrow('invalid_assistant_message');
    expect(called).toBe(false);
  });
});
