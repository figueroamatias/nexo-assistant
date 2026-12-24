import { createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { allowedUsers, type Config } from '../config.js';
export function validSignature(body: Buffer, signature: unknown, secret: string) {
  if (typeof signature !== 'string' || !/^sha256=[a-f0-9]{64}$/.test(signature)) return false;
  return timingSafeEqual(createHmac('sha256',secret).update(body).digest(),Buffer.from(signature.slice(7),'hex'));
}
const id=z.string().min(1).max(512);
const timestamp=z.string().regex(/^\d{1,12}$/).refine(v=>Number(v)>0 && Number(v)*1000<=Date.now()+300000);
const messageBase=z.object({id,from:z.string().regex(/^\d{6,20}$/),timestamp});
export const incomingMessage=z.discriminatedUnion('type',[
  messageBase.extend({type:z.literal('text'),text:z.object({body:z.string().min(1).max(4096)})}),
  messageBase.extend({type:z.literal('audio'),audio:z.object({id:z.string().regex(/^\d+$/),mime_type:z.string().max(100),sha256:z.string().max(100).optional()})}),
]);
export type IncomingMessage=z.infer<typeof incomingMessage>;
const statusSchema=z.object({id,recipient_id:z.string(),status:z.enum(['sent','delivered','read','failed']),timestamp,
  biz_opaque_callback_data:z.string().uuid().optional(),
  pricing:z.object({billable:z.boolean().optional(),pricing_model:z.string().max(50).optional(),category:z.string().max(50).optional(),type:z.string().max(50).optional()}).optional(),
  errors:z.array(z.object({code:z.number().int()})).max(10).optional(),
});
export type DeliveryStatus=z.infer<typeof statusSchema>;
export function eventReference(id:string,account:string,phone:string,secret:string) {
  return createHmac('sha256',secret).update(JSON.stringify(['nexo-ingress',account,phone,id])).digest('hex').slice(0,24);
}
const delivery = z.object({object:z.literal('whatsapp_business_account'),entry:z.array(z.object({id:z.string(),
  changes:z.array(z.object({field:z.string(),value:z.object({metadata:z.object({phone_number_id:z.string()}).optional(),
    messages:z.array(z.unknown()).optional(),statuses:z.array(z.unknown()).optional()})}))
}))});
export function parseEvents(body: Buffer, config: Config) {
  const parsed = delivery.parse(JSON.parse(body.toString('utf8')));
  const events = new Map<string,{id:string;payload:IncomingMessage;accountId:string;phoneId:string}>();
  const statuses: DeliveryStatus[]=[];const allowed=allowedUsers(config);
  const diagnostics=new Map<string,number>();
  const note=(reason:string)=>diagnostics.set(reason,(diagnostics.get(reason)??0)+1);
  for (const entry of parsed.entry) for (const change of entry.changes) {
    if(change.field!=='messages') {note('unsupported_change');continue;}
    if(entry.id!==config.META_WABA_ID || change.value.metadata?.phone_number_id!==config.META_PHONE_NUMBER_ID) {note('receiver_mismatch');continue;}
    for (const raw of change.value.messages ?? []) {
      const sender=z.object({from:z.string(),type:z.string()}).safeParse(raw);
      if(!sender.success) {note('message_shape_invalid');continue;}
      if(allowed.length>0&&!allowed.includes(sender.data.from)) {note('sender_not_allowed');continue;}
      if(!['text','audio'].includes(sender.data.type)) {note('message_type_unsupported');continue;}
      const message=incomingMessage.parse(raw);
      if(events.has(message.id))note('duplicate_in_payload');
      events.set(message.id,{id:message.id,payload:message,accountId:entry.id,phoneId:config.META_PHONE_NUMBER_ID!});
    }
    for(const raw of change.value.statuses ?? []) {
      const recipient=z.object({recipient_id:z.string()}).safeParse(raw);
      if(recipient.success && (allowed.length===0||allowed.includes(recipient.data.recipient_id)))statuses.push(statusSchema.parse(raw));
    }
  }
  return {events:[...events.values()],statuses,diagnostics:[...diagnostics].map(([reason,count])=>({reason,count}))};
}
