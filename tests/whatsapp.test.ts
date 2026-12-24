import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { migrate,seed,adapter,ownerA } from './helpers/database.js';
import { createHash, createHmac } from 'node:crypto';
import { readConfig } from '../src/config.js';
import { EventRepository } from '../src/repositories/events.js';
import { buildApp } from '../src/routes/app.js';
import { tick } from '../src/tasks/worker.js';
import { CloudApi } from '../src/providers/whatsapp.js';
import { GeminiTranscriber } from '../src/providers/transcription.js';
import { ProviderError } from '../src/providers/errors.js';
import type { IncomingMessage } from '../src/providers/meta.js';

const config=readConfig({CHANNEL_MODE:'whatsapp',DATABASE_URL:'postgres://test:test@localhost/test',META_APP_SECRET:'local-test-secret-only',META_VERIFY_TOKEN:'local-test-verify-only',
  WHATSAPP_ALLOWED_USER:'123456789',META_WABA_ID:'100',META_PHONE_NUMBER_ID:'200',META_ACCESS_TOKEN:'fake-meta-token',META_GRAPH_VERSION:'v99.0',
  WHATSAPP_SEND_ENABLED:'true',WHATSAPP_BUDGET_MICROS:'100',WHATSAPP_SERVICE_MAX_COST_MICROS:'10',WHATSAPP_BUDGET_CURRENCY:'USD',
  WHATSAPP_PRICING_VALID_UNTIL:'2099-01-01T00:00:00Z',WHATSAPP_PRICING_SOURCE:'https://developers.facebook.com/docs/whatsapp/pricing/',
  TRANSCRIPTION_PROVIDER:'gemini',GEMINI_API_KEY:'fake-gemini-key',GEMINI_TRANSCRIPTION_MODEL:'fake-model'});
let db:PGlite;let repo:EventRepository;let app:ReturnType<typeof buildApp>;
const sendText=vi.fn(async()=> 'wamid.outgoing');
const downloadAudio=vi.fn(async()=>({bytes:Buffer.from('audio sample'),mime:'audio/ogg'}));
const transcribe=vi.fn(async()=> 'hola desde el audio');
const services={config,transport:{sendText,downloadAudio},transcriber:{transcribe}};
beforeEach(async()=>{
  vi.clearAllMocks();sendText.mockResolvedValue('wamid.outgoing');transcribe.mockResolvedValue('hola desde el audio');
  db=new PGlite();await migrate(db);await seed(db);
  repo=new EventRepository(adapter(db),ownerA);
  app=buildApp(config,repo,false);
});
afterEach(async()=>{await app.close();await db.close();});
function message(id='wamid.incoming',secondsAgo=0):IncomingMessage {
  return {id,from:'123456789',timestamp:String(Math.floor(Date.now()/1000)-secondsAgo),type:'text',text:{body:'contenido privado'}};
}
function envelope(messages: unknown[]=[],statuses:unknown[]=[],account='100',phone='200') {
  return JSON.stringify({object:'whatsapp_business_account',entry:[{id:account,changes:[{field:'messages',value:{metadata:{phone_number_id:phone},messages,statuses}}]}]});
}
function post(payload:string,signature?:string) {return app.inject({method:'POST',url:'/webhooks/meta',headers:{'content-type':'application/json',
  'x-hub-signature-256':signature??`sha256=${createHmac('sha256',config.META_APP_SECRET!).update(payload).digest('hex')}`},payload});}
async function outgoing() {return (await db.query<Record<string,unknown>>('select * from nexo.outgoing_messages')).rows[0]!;}

describe('WhatsApp transport pipeline',()=>{
  it('receives signed text once, processes, sends and reconciles delivery without regression',async()=>{
    const payload=envelope([message(),message()]);await post(payload);await post(payload);
    await tick(repo,services);await tick(repo,services);
    expect(sendText).toHaveBeenCalledTimes(1);
    expect((await outgoing()).status).toBe('accepted');
    expect((await db.query('select code from nexo.technical_traces order by created_at')).rows).toEqual([{code:'received'},{code:'processed'},{code:'send_accepted'}]);
    const state={id:'wamid.outgoing',recipient_id:'123456789',timestamp:String(Math.floor(Date.now()/1000)),status:'read'};
    await post(envelope([],[state,state]));await post(envelope([],[{...state,status:'sent'}]));
    expect((await db.query('select * from nexo.delivery_events')).rows).toHaveLength(2);
    expect((await outgoing()).status).toBe('accepted');
  });
  it('transcribes audio only once across duplicated ingress and send retry, clearing audio memory',async()=>{
    const buffer=Buffer.from('private audio');downloadAudio.mockResolvedValueOnce({bytes:buffer,mime:'audio/ogg'});
    const audio={...message(),type:'audio',text:undefined,audio:{id:'300',mime_type:'audio/ogg'}};
    await post(envelope([audio]));await post(envelope([audio]));
    sendText.mockRejectedValueOnce(new ProviderError('meta_rate_limit',true));
    await tick(repo,services);
    await db.exec("update nexo.outgoing_messages set available_at=now()-interval '1 second'");
    await tick(repo,services);
    expect(downloadAudio).toHaveBeenCalledTimes(1);expect(transcribe).toHaveBeenCalledTimes(1);
    expect(buffer.every(b=>b===0)).toBe(true);expect(sendText).toHaveBeenCalledTimes(2);
    expect((await outgoing()).status).toBe('accepted');
    expect((await db.query('select processed_text from nexo.incoming_events')).rows[0]).toEqual({processed_text:'hola desde el audio'});
  });
  it('rejects invalid signatures and ignores foreign users, account and phone',async()=>{
    expect((await post(envelope([message()]),'sha256='+'0'.repeat(64))).statusCode).toBe(401);
    expect((await post(envelope([{...message(),from:'999999999'}]))).statusCode).toBe(200);
    await post(envelope([message()],[],'999'));await post(envelope([message()],[],'100','999'));
    expect((await db.query('select * from nexo.incoming_events')).rows).toHaveLength(0);
    await tick(repo,services);expect(sendText).not.toHaveBeenCalled();
  });
  it('blocks exactly 24 hours and checks the current window after delayed processing',async()=>{
    await post(envelope([message('old',86400)]));await tick(repo,services);
    expect(sendText).not.toHaveBeenCalled();expect((await outgoing()).error_code).toBe('window_closed');
    await post(envelope([message('fresh')]));
    await db.exec("update nexo.outgoing_messages set available_at=now()-interval '1 second'");
    await tick(repo,services);expect(sendText).toHaveBeenCalledTimes(1);
    // A newly authorized inbound interaction opens the window for the existing pending reply.
    expect((await db.query("select count(*)::int as n from nexo.send_reservations")).rows[0]).toEqual({n:1});
  });
  it('blocks paid sends without budget, verified pricing, and explicit activation',async()=>{
    await post(envelope([message()]));
    for(const override of [{WHATSAPP_BUDGET_MICROS:0},{WHATSAPP_PRICING_VALID_UNTIL:'2000-01-01T00:00:00Z'},{WHATSAPP_SEND_ENABLED:false}]) {
      await tick(repo,{...services,config:{...config,...override}});
      await db.exec("update nexo.outgoing_messages set available_at=now()-interval '1 second'");
    }
    expect(sendText).not.toHaveBeenCalled();expect((await db.query('select * from nexo.send_reservations')).rows).toHaveLength(0);
  });
  it('reserves budget atomically and never spends beyond the limit',async()=>{
    await post(envelope([message('first'),message('second')]));
    const limited={...services,config:{...config,WHATSAPP_BUDGET_MICROS:10}};
    await tick(repo,limited);await tick(repo,limited);
    expect(sendText).toHaveBeenCalledTimes(1);
    expect((await db.query('select reserved_micros from nexo.send_budgets')).rows[0]).toEqual({reserved_micros:10});
    expect((await db.query("select error_code from nexo.outgoing_messages where status='blocked'")).rows[0]).toEqual({error_code:'budget_exhausted'});
  });
  it('does not resend ambiguous POSTs, and correlates their callbacks',async()=>{
    await post(envelope([message()]));sendText.mockRejectedValueOnce(new ProviderError('meta_send_unknown',false,true));
    await tick(repo,services);await tick(repo,services);
    const row=await outgoing();expect(row.status).toBe('unknown');expect(sendText).toHaveBeenCalledTimes(1);
    const status={id:'wamid.reconciled',recipient_id:'123456789',status:'delivered',timestamp:String(Math.floor(Date.now()/1000)),biz_opaque_callback_data:row.id};
    await post(envelope([],[status]));
    expect((await outgoing()).provider_id).toBe('wamid.reconciled');expect((await outgoing()).status).toBe('accepted');
    await tick(repo,services);expect(sendText).toHaveBeenCalledTimes(1);
  });
  it('recovers a crash after claiming an outgoing message as unknown',async()=>{
    await post(envelope([message()]));const job=await repo.claim();await repo.processed(job!.id,job!.lease_token,'test','Recibido');
    expect(await repo.claimOutgoing(config)).toBeDefined();expect(await repo.claimOutgoing(config)).toBeUndefined();
    await db.exec("update nexo.outgoing_messages set lease_until=now()-interval '1 second'");
    await tick(repo,services);expect((await outgoing()).status).toBe('unknown');expect(sendText).not.toHaveBeenCalled();
  });
  it('recovers a claim but stale workers cannot enqueue a second reply',async()=>{
    await post(envelope([message()]));const first=await repo.claim();
    await db.exec("update nexo.jobs set lease_until=now()-interval '1 second'");
    const second=await repo.claim();await repo.processed(first!.id,first!.lease_token,'stale','stale');
    expect((await db.query('select * from nexo.outgoing_messages')).rows).toHaveLength(0);
    await repo.processed(second!.id,second!.lease_token,'fresh','fresh');await repo.processed(second!.id,second!.lease_token,'again','again');
    expect((await db.query('select body from nexo.outgoing_messages')).rows).toEqual([{body:'fresh'}]);
  });
  it('sanitizes processing failures and never stores exception text',async()=>{
    await post(envelope([{...message(),type:'audio',audio:{id:'300',mime_type:'audio/ogg'}}]));
    transcribe.mockRejectedValueOnce(new ProviderError('audio_bad'));
    await tick(repo,services);expect(String((await outgoing()).body)).toContain('No pude procesar');
    expect((await db.query('select processed_text from nexo.incoming_events')).rows[0]).toEqual({processed_text:null});
  });
  it('ignores foreign status recipients and does not let callbacks overwrite a different Meta ID',async()=>{
    await post(envelope([message()]));await tick(repo,services);const row=await outgoing();
    for(const recipient_id of ['999999999','123456789'])await post(envelope([],[{id:'other-id',recipient_id,status:'sent',timestamp:String(Math.floor(Date.now()/1000)),biz_opaque_callback_data:row.id}]));
    expect((await outgoing()).provider_id).toBe('wamid.outgoing');expect((await db.query('select * from nexo.delivery_events')).rows).toHaveLength(0);
  });
  it('never sends templates via the service-message path',async()=>{
    await post(envelope([message()]));const job=await repo.claim();await repo.processed(job!.id,job!.lease_token,'test','test');
    await db.exec("update nexo.outgoing_messages set kind='template'");await tick(repo,services);
    expect((await outgoing()).error_code).toBe('template_disabled');expect(sendText).not.toHaveBeenCalled();
  });
});

describe('provider HTTP contracts',()=>{
  it('sends bearer-authenticated text and opaque correlation, with bounded timeout',async()=>{
    const request=vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify({messages:[{id:'wamid.result'}]})));
    const client=new CloudApi(config,request);
    expect(await client.sendText('123456789','test','00000000-0000-4000-8000-000000000000')).toBe('wamid.result');
    const [url,options]=request.mock.calls[0]!;
    expect(url).toBe('https://graph.facebook.com/v99.0/200/messages');
    expect(options?.headers).toMatchObject({authorization:'Bearer fake-meta-token'});
    expect(JSON.parse(String(options?.body))).toMatchObject({type:'text',biz_opaque_callback_data:'00000000-0000-4000-8000-000000000000'});
    expect(options?.redirect).toBe('error');expect(options?.signal).toBeDefined();
  });
  it('distinguishes 429 rejections from ambiguous network, 5xx and malformed success',async()=>{
    const request=vi.fn<typeof fetch>();const client=new CloudApi(config,request);
    for(const response of [new Response('',{status:503}),new Response('{}',{status:200})]) {
      request.mockResolvedValueOnce(response);await expect(client.sendText('123456789','test','id')).rejects.toMatchObject({ambiguous:true,retryable:false});
    }
    request.mockRejectedValueOnce(new Error('secret connection data'));
    await expect(client.sendText('123456789','test','id')).rejects.toMatchObject({message:'meta_send_unknown',ambiguous:true});
    request.mockResolvedValueOnce(new Response('',{status:429,headers:{'retry-after':'20'}}));
    await expect(client.sendText('123456789','test','id')).rejects.toMatchObject({retryable:true,ambiguous:false,retryAfterSeconds:20});
  });
  it('downloads authenticated bounded audio and checks its checksum',async()=>{
    const bytes=Buffer.from('test audio');const sha256=createHash('sha256').update(bytes).digest('base64');
    const request=vi.fn<typeof fetch>().mockResolvedValueOnce(new Response(JSON.stringify({url:'https://lookaside.fbsbx.com/media',mime_type:'audio/ogg',file_size:bytes.length,sha256})))
      .mockResolvedValueOnce(new Response(bytes,{headers:{'content-type':'audio/ogg'}}));
    const audio=await new CloudApi(config,request).downloadAudio({id:'300',mime_type:'audio/ogg',sha256});
    expect(audio.bytes).toEqual(bytes);expect(request.mock.calls[1]![1]?.headers).toMatchObject({authorization:'Bearer fake-meta-token'});
  });
  it('rejects unsafe media hosts and oversized streaming downloads without forwarding credentials',async()=>{
    const request=vi.fn<typeof fetch>().mockResolvedValueOnce(new Response(JSON.stringify({url:'https://attacker.invalid/audio',mime_type:'audio/ogg',file_size:10})));
    await expect(new CloudApi(config,request).downloadAudio({id:'300',mime_type:'audio/ogg'})).rejects.toMatchObject({code:'unsafe_media_url'});
    expect(request).toHaveBeenCalledTimes(1);
    request.mockResolvedValueOnce(new Response(JSON.stringify({url:'https://lookaside.fbsbx.com/audio',mime_type:'audio/ogg',file_size:3})))
      .mockResolvedValueOnce(new Response('too much streaming data',{headers:{'content-type':'audio/ogg'}}));
    await expect(new CloudApi({...config,AUDIO_MAX_BYTES:3},request).downloadAudio({id:'300',mime_type:'audio/ogg'})).rejects.toMatchObject({code:'response_too_large'});
  });
  it('transcribes inline Gemini audio with key in header and sanitizes errors',async()=>{
    const request=vi.fn<typeof fetch>().mockResolvedValueOnce(new Response(JSON.stringify({candidates:[{content:{parts:[{text:'hola'}]}}]})));
    const client=new GeminiTranscriber(config,request);
    expect(await client.transcribe(Buffer.from('audio'),'audio/ogg')).toBe('hola');
    const [url,options]=request.mock.calls[0]!;expect(String(url)).not.toContain('fake-gemini-key');
    expect(options?.headers).toMatchObject({'x-goog-api-key':'fake-gemini-key'});
    expect(JSON.parse(String(options?.body)).contents[0].parts[0].inlineData.mimeType).toBe('audio/ogg');
    request.mockRejectedValueOnce(new Error('sensitive error'));
    await expect(client.transcribe(Buffer.from('audio'),'audio/ogg')).rejects.toMatchObject({message:'transcription_unavailable'});
  });
});
