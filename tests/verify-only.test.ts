import { createHmac } from 'node:crypto';
import { describe,expect,it,vi } from 'vitest';
import { readConfig } from '../src/config.js';
import type { Database } from '../src/providers/database.js';
import { EventRepository } from '../src/repositories/events.js';
import { buildApp } from '../src/routes/app.js';
import { tick } from '../src/tasks/worker.js';
import { CloudApi } from '../src/providers/whatsapp.js';
import { GeminiTranscriber } from '../src/providers/transcription.js';
import { envelope,input,transportConfig } from './helpers/transport.js';

const env={DATABASE_URL:'postgres://unused@127.0.0.1/unused',CHANNEL_MODE:'verify_only',META_VERIFY_TOKEN:'fake-verification-token-local-only'};
const config=readConfig(env);
function noDatabaseAccess() {
  const query=vi.fn<Database['query']>(async()=>{throw new Error('unexpected_database_access');});
  const transaction=vi.fn(()=>{throw new Error('unexpected_database_transaction');});
  return {query,transaction,repo:new EventRepository({query,transaction:async()=>transaction()})};
}
describe('verification-only channel',()=>{
  it('requires explicit opt-in and only a verify token, without provider credentials',()=>{
    expect(readConfig({DATABASE_URL:env.DATABASE_URL}).CHANNEL_MODE).toBe('disabled');
    expect(config.CHANNEL_MODE).toBe('verify_only');expect(config.WHATSAPP_SEND_ENABLED).toBe(false);
    expect(config.META_APP_SECRET).toBeUndefined();expect(config.META_ACCESS_TOKEN).toBeUndefined();
    expect(config.TRANSCRIPTION_PROVIDER).toBe('disabled');expect(config.WHATSAPP_BUDGET_MICROS).toBe(0);
  });
  it('rejects missing or weak tokens and conflicting send, transcription and budget flags',()=>{
    for(const override of [{META_VERIFY_TOKEN:undefined},{META_VERIFY_TOKEN:'short'},{WHATSAPP_SEND_ENABLED:'true'},
      {TRANSCRIPTION_PROVIDER:'gemini'},{WHATSAPP_BUDGET_MICROS:'1'},{CHANNEL_MODE:'verify-only'}])
      expect(()=>readConfig({...env,...override})).toThrow(/Invalid configuration/);
  });
  it('returns a correct challenge as plain text without consulting persistence or providers',async()=>{
    const db=noDatabaseAccess(),app=buildApp(config,db.repo,false);
    try {
      const response=await app.inject({method:'GET',url:'/webhooks/meta',query:{'hub.mode':'subscribe','hub.verify_token':env.META_VERIFY_TOKEN,'hub.challenge':'synthetic-123'}});
      expect(response.statusCode).toBe(200);expect(response.body).toBe('synthetic-123');
      expect(response.headers['content-type']).toMatch(/^text\/plain/);
      expect(db.query).not.toHaveBeenCalled();expect(db.transaction).not.toHaveBeenCalled();
    } finally {await app.close();}
  });
  it('allows a valid GET challenge while disabled, while keeping POST processing off',async()=>{
    const disabled=readConfig({...env,CHANNEL_MODE:'disabled'});
    const db=noDatabaseAccess(),app=buildApp(disabled,db.repo,false);
    try {
      const get=await app.inject({method:'GET',url:'/webhooks/meta',query:{'hub.mode':'subscribe','hub.verify_token':env.META_VERIFY_TOKEN,'hub.challenge':'disabled-channel-ok'}});
      expect(get.statusCode).toBe(200);expect(get.body).toBe('disabled-channel-ok');
      const post=await app.inject({method:'POST',url:'/webhooks/meta',payload:'{}',headers:{'content-type':'application/json'}});
      expect(post.statusCode).toBe(503);expect(post.json()).toEqual({error:'channel_disabled'});
      expect(db.query).not.toHaveBeenCalled();expect(db.transaction).not.toHaveBeenCalled();
    } finally {await app.close();}
  });
  it('rejects wrong tokens, mode and missing challenge without leaking the token',async()=>{
    const db=noDatabaseAccess(),app=buildApp(config,db.repo,false);
    try {
      const invalidQueries:Record<string,string>[]=[
        {'hub.mode':'subscribe','hub.verify_token':'wrong-token','hub.challenge':'123'},
        {'hub.mode':'wrong','hub.verify_token':env.META_VERIFY_TOKEN,'hub.challenge':'123'},
        {'hub.mode':'subscribe','hub.verify_token':env.META_VERIFY_TOKEN},
      ];
      for(const query of invalidQueries) {
        const response=await app.inject({method:'GET',url:'/webhooks/meta',query});
        expect(response.statusCode).toBe(403);expect(response.body).not.toContain(env.META_VERIFY_TOKEN);
      }
      expect(db.query).not.toHaveBeenCalled();expect(db.transaction).not.toHaveBeenCalled();
    } finally {await app.close();}
  });
  it('rejects even correctly signed text, audio and delivery POSTs before any persistence',async()=>{
    const db=noDatabaseAccess();
    const populated={...transportConfig,...config,META_APP_SECRET:transportConfig.META_APP_SECRET};
    const app=buildApp(populated,db.repo,false);
    try {
      const delivery=JSON.parse(envelope([]));
      delivery.entry[0].changes[0].value.statuses=[{id:'synthetic-status',status:'sent',recipient_id:'123456789',timestamp:'1'}];
      for(const body of [envelope([input('text','123456789','text').payload]),envelope([input('audio').payload]),JSON.stringify(delivery),'malformed-json']) {
        const signature=createHmac('sha256',transportConfig.META_APP_SECRET!).update(body).digest('hex');
        const response=await app.inject({method:'POST',url:'/webhooks/meta',payload:body,
          headers:{'content-type':'application/json','x-hub-signature-256':`sha256=${signature}`}});
        expect(response.statusCode).toBe(503);expect(response.json()).toEqual({error:'channel_disabled'});
      }
      expect(db.query).not.toHaveBeenCalled();expect(db.transaction).not.toHaveBeenCalled();
    } finally {await app.close();}
  });
  it('never reads, claims or retries queued work and never calls injected transports',async()=>{
    const db=noDatabaseAccess(),sendText=vi.fn(),downloadAudio=vi.fn(),transcribe=vi.fn();
    await tick(db.repo,{config,transport:{sendText,downloadAudio},transcriber:{transcribe}});
    expect(db.query).not.toHaveBeenCalled();expect(db.transaction).not.toHaveBeenCalled();
    for(const call of [sendText,downloadAudio,transcribe])expect(call).not.toHaveBeenCalled();
  });
  it('blocks direct provider calls even if a caller bypasses config validation and forces paid flags',async()=>{
    const forced={...transportConfig,CHANNEL_MODE:'verify_only' as const};
    const request=vi.fn<typeof fetch>(),transport=new CloudApi(forced,request),transcriber=new GeminiTranscriber(forced,request);
    await expect(transport.sendText('123456789','synthetic','id')).rejects.toMatchObject({code:'channel_disabled'});
    await expect(transport.downloadAudio({id:'300',mime_type:'audio/ogg'})).rejects.toMatchObject({code:'channel_disabled'});
    await expect(transcriber.transcribe(Buffer.from('synthetic'),'audio/ogg')).rejects.toMatchObject({code:'channel_disabled'});
    expect(request).not.toHaveBeenCalled();
  });
});
