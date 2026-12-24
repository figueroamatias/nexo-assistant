import { beforeEach,afterEach,it,expect,vi } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { createHash } from 'node:crypto';
import { migrate,seed,adapter,ownerA,ownerB } from './helpers/database.js';
import { transportConfig as config,input,envelope,signed } from './helpers/transport.js';
import { EventRepository } from '../src/repositories/events.js';
import { buildApp } from '../src/routes/app.js';
import { tick } from '../src/tasks/worker.js';
import { ProviderError } from '../src/providers/errors.js';
import { CloudApi } from '../src/providers/whatsapp.js';
import { GeminiTranscriber } from '../src/providers/transcription.js';
import { UserAdministration } from '../src/services/users.js';
let db:PGlite,repo:EventRepository;
beforeEach(async()=>{db=new PGlite();await migrate(db);await seed(db);repo=new EventRepository(adapter(db));});
afterEach(async()=>{await db.close();});
function services() {
  return {config,transport:{sendText:vi.fn(async(_to:string,_text:string,id:string)=>`wamid.local.${id}`),
    downloadAudio:vi.fn(async()=>({bytes:Buffer.from('synthetic audio'),mime:'audio/ogg'}))},
    transcriber:{transcribe:vi.fn(async()=> 'synthetic transcript')}};
}
async function job() {return (await db.query<Record<string,unknown>>('SELECT * FROM nexo.jobs ORDER BY created_at')).rows[0]!;}
it('retries an explicit Graph 400 rejection once without retranscribing or duplicating ingress/callbacks',async()=>{
  await repo.accept([input('graph-retry'),input('graph-retry')]);const s=services();
  const request=vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({error:{code:130429,error_subcode:42,is_transient:true}},{status:400,headers:{'retry-after':'20'}}))
    .mockResolvedValueOnce(Response.json({messages:[{id:'wamid.graph.retry'}]}));
  const client=new CloudApi(config,request),transport={...s.transport,sendText:client.sendText.bind(client)};
  await tick(repo,{...s,transport});await tick(repo,{...s,transport});
  expect(request).toHaveBeenCalledTimes(1);
  expect((await db.query('SELECT status,error_code FROM nexo.outgoing_messages')).rows[0]).toEqual({status:'pending',error_code:'meta_send_transient:g130429:s42'});
  await db.exec("UPDATE nexo.outgoing_messages SET available_at=now()-interval '1 second'");await tick(repo,{...s,transport});
  expect(request).toHaveBeenCalledTimes(2);expect(s.transcriber.transcribe).toHaveBeenCalledTimes(1);
  const out=(await db.query<{id:string;status:string;attempts:number}>('SELECT * FROM nexo.outgoing_messages')).rows[0]!;
  expect(out).toMatchObject({status:'accepted',attempts:2});
  const status={id:'wamid.graph.retry',recipient_id:'123456789',status:'sent' as const,timestamp:String(Math.floor(Date.now()/1000)),biz_opaque_callback_data:out.id};
  await repo.recordStatuses([status,status],config);await tick(repo,{...s,transport});
  expect(request).toHaveBeenCalledTimes(2);expect((await db.query('SELECT count(*)::int AS n FROM nexo.delivery_events')).rows[0]).toEqual({n:1});
});
it('rechecks personal budget and connection state before retrying a transient Graph send rejection',async()=>{
  await repo.accept([input('retry-authorized','123456789','text')]);const s=services();
  const request=vi.fn<typeof fetch>().mockImplementation(async()=>Response.json({error:{code:130429,is_transient:true}},{status:400}));
  const client=new CloudApi(config,request),transport={...s.transport,sendText:client.sendText.bind(client)};
  await tick(repo,{...s,transport});
  await new UserAdministration(adapter(db)).setBudget(ownerA,'whatsapp_cost','USD',10);
  await db.exec("UPDATE nexo.outgoing_messages SET available_at=now()-interval '1 second'");await tick(repo,{...s,transport});
  expect((await db.query('SELECT attempts,error_code FROM nexo.outgoing_messages')).rows[0]).toEqual({attempts:1,error_code:'usage_limit_exhausted'});
  await new UserAdministration(adapter(db)).setBudget(ownerA,'whatsapp_cost','USD',100);
  await db.exec("UPDATE nexo.channel_connections SET status='suspended'");
  await db.exec("UPDATE nexo.outgoing_messages SET available_at=now()-interval '1 second'");await tick(repo,{...s,transport});
  expect(request).toHaveBeenCalledTimes(1);
  expect((await db.query('SELECT reserved_micros FROM nexo.send_budgets')).rows[0]).toEqual({reserved_micros:10});
});
it('retains sanitized download diagnostics through retry and success, honoring Retry-After',async()=>{
  await repo.accept([input('download-retry')]);const s=services();
  s.transport.downloadAudio.mockRejectedValueOnce(new ProviderError('media_metadata_failed',true,false,30,{code:130429,subcode:42,transient:true}));
  await tick(repo,s);
  expect(await job()).toMatchObject({status:'pending',attempts:1,error_code:'download:retryable:media_metadata_failed:g130429:s42'});
  expect(Number((await db.query<{seconds:number}>('SELECT extract(epoch FROM available_at-now())::float8 AS seconds FROM nexo.jobs')).rows[0]!.seconds)).toBeGreaterThan(25);
  await db.exec("UPDATE nexo.jobs SET available_at=now()-interval '1 second'");await tick(repo,s);
  expect(await job()).toMatchObject({status:'done',attempts:2,error_code:'download:retryable:media_metadata_failed:g130429:s42'});
  expect(s.transcriber.transcribe).toHaveBeenCalledTimes(1);expect(s.transport.sendText).toHaveBeenCalledTimes(1);
});
it('records a permanent transcription failure without storing provider response or leaking it to the reply',async()=>{
  await repo.accept([input('transcription-failure')]);const s=services();const bytes=Buffer.from('private synthetic audio');
  s.transport.downloadAudio.mockResolvedValueOnce({bytes,mime:'audio/ogg'});
  const transcriber=new GeminiTranscriber(config,vi.fn<typeof fetch>().mockResolvedValue(new Response('PRIVATE PROVIDER DETAILS',{status:400})));
  await tick(repo,{...s,transcriber});
  expect(await job()).toMatchObject({status:'done',error_code:'transcription:permanent:transcription_rejected'});
  expect(bytes.every(value=>value===0)).toBe(true);
  const out=(await db.query<{body:string}>('SELECT body FROM nexo.outgoing_messages')).rows;
  expect(out[0]!.body).toContain('No pude procesar');expect(JSON.stringify(out)).not.toContain('PRIVATE');
  expect((await db.query('SELECT processed_text FROM nexo.incoming_events')).rows[0]).toEqual({processed_text:null});
});
it('caps recoverable transcription failures at five attempts, preserves diagnostics and clears each buffer',async()=>{
  await repo.accept([input('retry-limit'),input('retry-limit')]);const s=services();const buffers:Buffer[]=[];
  s.transport.downloadAudio.mockImplementation(async()=>{const bytes=Buffer.from('synthetic');buffers.push(bytes);return {bytes,mime:'audio/ogg'};});
  const request=vi.fn<typeof fetch>().mockImplementation(async()=>new Response('',{status:503}));
  const transcriber=new GeminiTranscriber(config,request);
  for(let i=0;i<5;i++) {await db.exec("UPDATE nexo.jobs SET available_at=now()-interval '1 second'");await tick(repo,{...s,transcriber});}
  await tick(repo,{...s,transcriber});
  expect(await job()).toMatchObject({status:'done',attempts:5,error_code:'transcription:exhausted:transcription_rejected'});
  expect(request).toHaveBeenCalledTimes(5);expect(s.transport.sendText).toHaveBeenCalledTimes(1);
  expect(buffers).toHaveLength(5);expect(buffers.every(bytes=>bytes.every(value=>value===0))).toBe(true);
  expect((await db.query('SELECT count(*)::int AS n FROM nexo.incoming_events')).rows[0]).toEqual({n:1});
});
it('never persists an untrusted ProviderError code as diagnostic content',async()=>{
  await repo.accept([input('untrusted-error')]);const s=services();
  s.transport.downloadAudio.mockRejectedValueOnce(new ProviderError('SECRET token=private-personal-value'));
  await tick(repo,s);
  expect(await job()).toMatchObject({error_code:'download:permanent:processing_unavailable'});
  expect(JSON.stringify(await job())).not.toContain('SECRET');
});
it('suspension during download stops transcription/sending, clears the buffer and records the authorization stage',async()=>{
  await repo.accept([input('suspend-in-flight')]);const s=services();const bytes=Buffer.from('synthetic');
  s.transport.downloadAudio.mockImplementationOnce(async()=>{await db.exec("UPDATE nexo.channel_connections SET status='suspended'");return {bytes,mime:'audio/ogg'};});
  await tick(repo,s);
  expect(await job()).toMatchObject({status:'failed',error_code:'authorization:permanent:access_or_lease_unavailable'});
  expect(s.transcriber.transcribe).not.toHaveBeenCalled();expect(s.transport.sendText).not.toHaveBeenCalled();
  expect(bytes.every(value=>value===0)).toBe(true);
  await repo.accept([input('suspended-ingress')]);await tick(repo,s);
  expect((await db.query('SELECT count(*)::int AS n FROM nexo.incoming_events')).rows[0]).toEqual({n:1});
});
it('deactivation during transcription prevents persistence or sending and still clears audio',async()=>{
  await repo.accept([input('deactivate-transcribing')]);const s=services();const bytes=Buffer.from('synthetic');
  s.transport.downloadAudio.mockResolvedValueOnce({bytes,mime:'audio/ogg'});
  s.transcriber.transcribe.mockImplementationOnce(async()=>{await new UserAdministration(adapter(db)).deactivate(ownerA);return 'never persist';});
  await expect(tick(repo,s)).rejects.toThrow('user_unavailable');
  expect(bytes.every(value=>value===0)).toBe(true);expect(s.transport.sendText).not.toHaveBeenCalled();
  expect((await db.query('SELECT * FROM nexo.outgoing_messages')).rows).toHaveLength(0);
  expect((await db.query('SELECT processed_text FROM nexo.incoming_events')).rows[0]).toEqual({processed_text:null});
});
it('handles AMR with a controlled failure and never calls Gemini for an unsupported format',async()=>{
  await repo.accept([input('amr')]);const s=services();const bytes=Buffer.from('synthetic AMR');
  s.transport.downloadAudio.mockResolvedValueOnce({bytes,mime:'audio/amr'});const request=vi.fn<typeof fetch>();
  await tick(repo,{...s,transcriber:new GeminiTranscriber(config,request)});
  expect(await job()).toMatchObject({error_code:'transcription:permanent:transcription_format_unsupported'});
  expect(request).not.toHaveBeenCalled();expect(bytes.every(value=>value===0)).toBe(true);expect(s.transport.sendText).toHaveBeenCalledTimes(1);
});
it('logs categorized ingress decisions and stable opaque correlation without message content, phones or credentials',async()=>{
  const lines:string[]=[];const app=buildApp(config,repo,{stream:{write:(line:string)=>{lines.push(line);}}});
  const raw=input('PRIVATE-MESSAGE-ID').payload;
  try {
    const payload=envelope([raw,raw]);await app.inject({method:'POST',url:'/webhooks/meta',headers:signed(payload),payload});
    await app.inject({method:'POST',url:'/webhooks/meta',headers:signed(payload),payload});
    for(const body of [envelope([input('unknown','555555555').payload]),envelope([raw],'999'),envelope([{...raw,type:'image'}]),'{'])
      await app.inject({method:'POST',url:'/webhooks/meta',headers:signed(body),payload:body});
    await app.inject({method:'POST',url:'/webhooks/meta',headers:{...signed(payload),'x-hub-signature-256':'sha256='+'0'.repeat(64)},payload});
    const decisions=lines.map(line=>JSON.parse(line) as {reason:string;event_ref?:string;job_id?:string});
    expect(decisions.map(x=>x.reason)).toEqual(expect.arrayContaining(['persisted','duplicate','duplicate_in_payload','identity_unavailable','receiver_mismatch','message_type_unsupported','payload_invalid','signature_invalid']));
    const a=decisions.find(x=>x.reason==='persisted')!,b=decisions.find(x=>x.reason==='duplicate')!;
    expect(a.event_ref).toMatch(/^[a-f0-9]{24}$/);expect(a.event_ref).toBe(b.event_ref);expect(a.job_id).toBe(b.job_id);
    for(const privateValue of ['PRIVATE-MESSAGE-ID','123456789','555555555','synthetic private text',config.META_APP_SECRET!,config.META_ACCESS_TOKEN!])
      expect(lines.join('')).not.toContain(privateValue);
  } finally {await app.close();}
});
it('processes interleaved text/audio for both users concurrently through signed ingress and mocked HTTP adapters',async()=>{
  const data={A:Buffer.from('synthetic A'),B:Buffer.from('synthetic B')};
  const sent:{to:string;text:{body:string};biz_opaque_callback_data:string}[]=[];let downloads=0,transcriptions=0;
  const request:typeof fetch=async(url,options)=>{
    const target=String(url);
    if(target.endsWith('/messages')) {const body=JSON.parse(String(options?.body)) as typeof sent[number];sent.push(body);return Response.json({messages:[{id:`wamid.local.${body.biz_opaque_callback_data}`}]});}
    if(target.includes('generativelanguage.googleapis.com')) {transcriptions++;const encoded=JSON.parse(String(options?.body)).contents[0].parts[0].inlineData.data as string;
      return Response.json({candidates:[{finishReason:'STOP',content:{parts:[{text:encoded===data.A.toString('base64')?'private transcript A':'private transcript B'}]}}]});}
    if(target.startsWith('https://graph.facebook.com/')) {const bytes=target.includes('/300?')?data.A:data.B;
      return Response.json({url:`https://lookaside.fbsbx.com/${bytes===data.A?'A':'B'}`,mime_type:'audio/ogg',file_size:bytes.length,sha256:createHash('sha256').update(bytes).digest('base64')});}
    if(target.startsWith('https://lookaside.fbsbx.com/')) {downloads++;return new Response(target.endsWith('/A')?data.A:data.B,{headers:{'content-type':'audio/ogg'}});}
    throw new Error('unexpected_mock_url');
  };
  const app=buildApp(config,repo,false);
  try {
    const payload=envelope([input('a-text','123456789','text').payload,input('b-audio','987654321','audio','301').payload,
      input('a-audio','123456789','audio','300').payload,input('b-text','987654321','text').payload]);
    for(let n=0;n<2;n++)expect((await app.inject({method:'POST',url:'/webhooks/meta',headers:signed(payload),payload})).statusCode).toBe(200);
    const s={config,transport:new CloudApi(config,request),transcriber:new GeminiTranscriber(config,request)};
    for(let n=0;n<2;n++)await Promise.all([tick(repo.forUser(ownerA),s),tick(repo.forUser(ownerB),s)]);
    expect(sent).toHaveLength(4);expect(downloads).toBe(2);expect(transcriptions).toBe(2);
    for(const [phone,mine,other] of [['123456789','A','B'],['987654321','B','A']]) {
      const replies=sent.filter(x=>x.to===phone);expect(replies).toHaveLength(2);
      expect(replies.some(x=>x.text.body.includes(`private transcript ${mine}`))).toBe(true);
      expect(replies.some(x=>x.text.body.includes(`private transcript ${other}`))).toBe(false);
    }
    const conversation=(await repo.forUser(ownerB).conversations())[0]!;
    expect(await repo.forUser(ownerA).messages(String(conversation.id))).toEqual([]);
    expect((await db.query('SELECT count(*)::int AS n FROM nexo.incoming_events')).rows[0]).toEqual({n:4});
    for(const row of (await db.query<{owner_id:string|null;metric:string;allocated_amount:number}>('SELECT owner_id,metric,allocated_amount FROM nexo.usage_budgets')).rows)
      expect(row.allocated_amount).toBe(row.metric==='whatsapp_cost'?(row.owner_id===null?40:20):(row.owner_id===null?2:1));
    for(const row of (await db.query<{id:string;provider_id:string;recipient:string}>('SELECT id,provider_id,recipient FROM nexo.outgoing_messages')).rows) {
      const callback=JSON.parse(envelope([]));callback.entry[0].changes[0].value.statuses=[{id:row.provider_id,recipient_id:row.recipient,status:'delivered',timestamp:String(Math.floor(Date.now()/1000)),biz_opaque_callback_data:row.id}];
      const body=JSON.stringify(callback);for(let n=0;n<2;n++)await app.inject({method:'POST',url:'/webhooks/meta',headers:signed(body),payload:body});
    }
    expect((await db.query('SELECT count(*)::int AS n FROM nexo.delivery_events')).rows[0]).toEqual({n:4});
    await tick(repo,s);expect(sent).toHaveLength(4);
  } finally {await app.close();data.A.fill(0);data.B.fill(0);}
});
it('does not retry a Gemini 429 on audio and tells the user the free quota is exhausted',async()=>{
  await repo.accept([input('rate-limited-audio')]);const s=services();
  s.transport.downloadAudio.mockImplementation(async()=>({bytes:Buffer.from('synthetic'),mime:'audio/ogg'}));
  const request=vi.fn<typeof fetch>().mockImplementation(async()=>new Response('',{status:429,headers:{'retry-after':'60'}}));
  const transcriber=new GeminiTranscriber(config,request);
  for(let i=0;i<3;i++) {await db.exec("UPDATE nexo.jobs SET available_at=now()-interval '1 second'");await tick(repo,{...s,transcriber});}
  expect(await job()).toMatchObject({status:'done',attempts:1,error_code:'transcription:permanent:transcription_rate_limited'});
  expect(request).toHaveBeenCalledTimes(1);
  const out=(await db.query<{body:string}>('SELECT body FROM nexo.outgoing_messages')).rows;
  expect(out).toHaveLength(1);expect(out[0]!.body).toContain('límite gratuito');
});
