import type { EventRepository } from '../repositories/events.js';
import { allowedUsers,messageProcessingEnabled, type Config } from '../config.js';
import { incomingMessage } from '../providers/meta.js';
import { ProviderError,processingDiagnostic,technicalCode,type ProcessingStage } from '../providers/errors.js';
import type { WhatsAppTransport } from '../providers/whatsapp.js';
import type { Transcriber } from '../providers/transcription.js';
import { UsageService } from '../services/usage.js';
import { AssistantSettings } from '../services/settings.js';
import type { AssistantPort } from '../assistant/contracts.js';
import { asUser } from '../providers/database.js';
import { metaSuspended } from '../services/meta-budget.js';
/** Prepared on the first message of the user's local day; never sent on Nexo's own initiative. */
export interface DailySummaryPort {forFirstMessage(owner:string,receivedAt:Date):Promise<string|undefined>}
export interface WorkerServices {config:Config;transport:WhatsAppTransport;transcriber:Transcriber;assistant?:AssistantPort;summary?:DailySummaryPort}
const cursors=new WeakMap<EventRepository,string>();
const WHATSAPP_MAX=4096;
export async function tick(root: EventRepository, services: WorkerServices) {
  if(!messageProcessingEnabled(services.config))return;
  const owners=await root.pendingOwners();
  const previous=cursors.get(root)??'';
  const owner=owners.find(id=>id>previous)??owners[0];
  if(!owner)return;
  cursors.set(root,owner);
  const repo=root.forUser(owner);
  const usage=new UsageService(repo.db,owner);
  await repo.reap();
  const job=await repo.claim();
  if(job) {
    const checkAccess=async()=>{
      if(await repo.jobAllowed(job.id,job.lease_token))return true;
      await repo.permanentFailure(job.id,job.lease_token,'authorization:permanent:access_or_lease_unavailable');
      return false;
    };
    let lost=false;let renewal=Promise.resolve();
    const heartbeat=setInterval(()=>{renewal=renewal.then(async()=>{
      if(!await repo.renew(job.id,job.lease_token))lost=true;
    }).catch(()=>{lost=true;});},10000);
    try {
      const parsed=incomingMessage.safeParse(job.payload);
      const allowed=allowedUsers(services.config);
      if(!parsed.success || job.account_id!==services.config.META_WABA_ID || job.phone_number_id!==services.config.META_PHONE_NUMBER_ID || allowed.length>0&&!allowed.includes(parsed.data.from)) {
        await repo.permanentFailure(job.id,job.lease_token,'invalid_or_unscoped_event');
      } else if(await asUser(repo.db,owner,client=>metaSuspended(client,owner))) {
        // After the monthly cut-off no new replies (nor Gemini/transcription calls) are generated until reactivation.
        await repo.processedWithoutReply(job.id,job.lease_token,'meta_budget_exhausted');
      } else {
        const message=parsed.data;
        let stage:ProcessingStage='processing';
        try {
          let text:string;
          if(message.type==='text')text=message.text.body;
          else {
            stage='authorization';
            if(services.config.TRANSCRIPTION_PROVIDER==='disabled')throw new ProviderError('transcription_disabled');
            if(!await checkAccess())return;
            if(!(await new AssistantSettings(repo.db,owner).get())?.transcription_enabled)throw new ProviderError('transcription_not_authorized');
            stage='quota';
            if(!await usage.reserve(String(job.id),Number(job.attempts),'transcription_calls','calls',1))throw new ProviderError('usage_limit_exhausted');
            if(!await checkAccess())return;
            stage='download';
            const audio=await services.transport.downloadAudio(message.audio);
            try {
              if(!await checkAccess())return;
              stage='transcription';
              text=await services.transcriber.transcribe(audio.bytes,audio.mime);
              await usage.outcome(String(job.id),Number(job.attempts),'transcription_calls','confirmed');
            }finally{audio.bytes.fill(0);}
          }
          stage='processing';
          if(lost || !await checkAccess())return;
          const reply=services.config.CONVERSATION_ENABLED
            ? await (()=>{
              if(!services.assistant)throw new ProviderError('conversation_unavailable');
              return services.assistant.respond({userId:owner,identityId:String(job.identity_id),conversationId:String(job.conversation_id),
                job:{id:String(job.id),leaseToken:String(job.lease_token)}},
              {id:String(job.event_id),text,kind:message.type,receivedAt:new Date(Number(message.timestamp)*1000)});
            })()
            : message.type==='audio'
            ? `Recibí y transcribí tu audio: ${text.slice(0,3500)}`
            : 'Recibí y procesé tu mensaje de texto.';
          let summary:string|undefined;
          try {summary=services.config.CONVERSATION_ENABLED?await services.summary?.forFirstMessage(owner,new Date(Number(message.timestamp)*1000)):undefined;}
          catch {summary=undefined;}
          // One WhatsApp message holds 4096 characters: if summary and reply do not fit together, they go as two messages,
          // summary first, so neither is cut.
          const joined=summary?`${summary}\n\n${reply}`:reply;
          const fits=joined.length<=WHATSAPP_MAX;
          if(!lost && await checkAccess())await repo.processed(job.id,job.lease_token,text,fits?joined:reply,undefined,fits?undefined:summary);
        } catch(error) {
          if(lost)return;
          const safe=error instanceof ProviderError?error:new ProviderError('processing_unavailable',true);
          const diagnostic=processingDiagnostic(stage,safe,Number(job.attempts));
          if(safe.retryable && Number(job.attempts)<5)await repo.fail(job.id,job.lease_token,diagnostic,safe.retryAfterSeconds);
          else await repo.processed(job.id,job.lease_token,null,safe.code==='transcription_rate_limited'
            ?'Gemini llegó a su límite gratuito por ahora y no pude transcribir el audio. Probá en unos minutos o mandalo como texto.'
            :'No pude procesar el mensaje. Probá enviándolo como texto.',diagnostic);
        }
      }
    } finally {clearInterval(heartbeat);await renewal;}
  }
  const outgoing=await repo.claimOutgoing(services.config);
  if(!outgoing)return;
  try {
    // The reservation precedes network I/O; a crash now is reconciled, never replayed blindly.
    if(!await repo.outgoingStillAllowed(outgoing.id,outgoing.send_token)) {
      await repo.outgoingFailed(outgoing.id,'window_or_lease_expired',false,false,0,outgoing.send_token);return;
    }
    const providerId=await services.transport.sendText(String(outgoing.recipient),String(outgoing.body),String(outgoing.id));
    await repo.outgoingAccepted(outgoing.id,providerId,outgoing.send_token);
    await usage.outcome(String(outgoing.id),Number(outgoing.attempts),'whatsapp_cost','confirmed');
  } catch(error) {
    const safe=error instanceof ProviderError?error:new ProviderError('send_result_unknown',false,true);
    await repo.outgoingFailed(outgoing.id,technicalCode(safe),safe.ambiguous,safe.retryable,safe.retryAfterSeconds,outgoing.send_token);
    await usage.outcome(String(outgoing.id),Number(outgoing.attempts),'whatsapp_cost','uncertain');
  }
}
