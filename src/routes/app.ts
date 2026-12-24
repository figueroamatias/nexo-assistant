import Fastify, { LogController,type FastifyLoggerOptions } from 'fastify';
import type { LoggerOptions } from 'pino';
import { messageProcessingEnabled,type Config } from '../config.js';
import type { EventRepository } from '../repositories/events.js';
import { validSignature, parseEvents,eventReference } from '../providers/meta.js';
import { safeLogLine,safeLogRecord } from '../logging.js';
export function buildApp(config: Config, repo: EventRepository, logging:boolean|FastifyLoggerOptions = true) {
  const logger: false|(FastifyLoggerOptions&LoggerOptions)=logging===false?false:{...(typeof logging==='object'?logging:{}),
    serializers:{req:()=>({}),res:()=>({}),err:()=>({type:'Error',message:'dependency_failure',stack:''})},
    formatters:{log:object=>safeLogRecord(object as Record<string,unknown>),bindings:safeLogRecord},
    hooks:{streamWrite:safeLogLine,logMethod(args,method) {
      // Pino's separate message argument bypasses formatters.log. Drop it too, including error.message strings.
      const entry=args[0];
      method.call(this,safeLogRecord(entry&&typeof entry==='object'?entry as Record<string,unknown>:{}));
    }}};
  const app = Fastify({logger,logController:new LogController({disableRequestLogging:true}),bodyLimit:262144});
  app.removeContentTypeParser('application/json');
  app.addContentTypeParser('application/json',{parseAs:'buffer'},(_request,body,done)=>done(null,body));
  app.setErrorHandler((error,request,reply)=>{
    const code = typeof error === 'object' && error !== null && 'statusCode' in error ? Number(error.statusCode) : 503;
    const status=code>=400 && code<500 ? code : 503;
    app.log.warn({code:status<500 ? 'request_rejected':'dependency_failure',request_id:request.id},'Request failed');
    void reply.code(status).send({error:status<500 ? 'invalid_request':'service_unavailable'});
  });
  // HTTPS only in production (Render terminates TLS): browsers never downgrade the OAuth callbacks (T-025/T-027).
  if(config.NODE_ENV==='production')app.addHook('onSend',async(_request,reply,payload)=>{reply.header('strict-transport-security','max-age=31536000; includeSubDomains');return payload;});
  app.get('/health',async()=>({status:'ok'}));
  app.get('/ready',async(_request,reply)=>{
    try {await repo.ready();return {status:'ready'};} catch {return reply.code(503).send({status:'not_ready'});}
  });
  app.get('/webhooks/meta',async(request,reply)=>{
    // Verification is deliberately independent of inbound processing. This lets
    // Meta validate the callback while the channel, worker and transport remain off.
    if(!config.META_VERIFY_TOKEN)return reply.code(503).send({error:'channel_disabled'});
    const q=request.query as Record<string,unknown>;
    if(q['hub.mode']!=='subscribe' || q['hub.verify_token']!==config.META_VERIFY_TOKEN ||
      typeof q['hub.challenge']!=='string') return reply.code(403).send({error:'forbidden'});
    return reply.type('text/plain').send(q['hub.challenge']);
  });
  app.post('/webhooks/meta',async(request,reply)=>{
    const note=(reason:string,fields:{count?:number;event_ref?:string;job_id?:string}={})=>
      app.log.info({code:'ingress',request_id:request.id,reason,...fields},'Ingress decision');
    if(!messageProcessingEnabled(config)||!config.META_APP_SECRET) {note('channel_disabled');return reply.code(503).send({error:'channel_disabled'});}
    const raw=request.body;
    if(!Buffer.isBuffer(raw) || !validSignature(raw,request.headers['x-hub-signature-256'],config.META_APP_SECRET)) {
      note('signature_invalid');return reply.code(401).send({error:'invalid_signature'});
    }
    if(!config.META_WABA_ID || !config.META_PHONE_NUMBER_ID) {note('receiver_unconfigured');return reply.code(503).send({error:'service_unavailable'});}
    let events;
    try {events=parseEvents(raw,config);} catch {note('payload_invalid');return reply.code(400).send({error:'invalid_payload'});}
    for(const diagnostic of events.diagnostics)note(diagnostic.reason,{count:diagnostic.count});
    const outcomes=await repo.accept(events.events);
    for(const outcome of outcomes) {
      const event=events.events[outcome.index]!;
      note(outcome.outcome,{event_ref:eventReference(event.id,event.accountId,event.phoneId,config.META_APP_SECRET),job_id:outcome.jobId});
    }
    await repo.recordStatuses(events.statuses,config);
    return {status:'accepted'};
  });
  return app;
}
