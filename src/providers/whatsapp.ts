import { createHash } from 'node:crypto';
import { z } from 'zod';
import { allowedUsers, type Config } from '../config.js';
import { ProviderError, boundedBody, readJson } from './errors.js';
import { graphFailure } from './graph-errors.js';
import type { IncomingMessage } from './meta.js';
import type { MessageTransport } from '../channels/contracts.js';

export type WhatsAppTransport=MessageTransport;
const mediaSchema=z.object({url:z.url(),mime_type:z.string(),file_size:z.number().int().positive(),sha256:z.string().optional()});
export const audioTypes=new Set(['audio/aac','audio/mp4','audio/mpeg','audio/amr','audio/ogg','audio/wav','audio/webm']);
// Argentine mobiles arrive as wa_id 549+10 digits, but Cloud API (test-number recipient list) only accepts
// 54+10 digits (error 131030). Identity, allowlist and window checks keep using the wa_id; only the Graph `to` changes.
export function graphRecipient(waId:string) {return /^549\d{10}$/.test(waId)?'54'+waId.slice(3):waId;}
export class CloudApi implements WhatsAppTransport {
  constructor(private config: Config, private request: typeof fetch=fetch) {}
  private get root() {
    if(this.config.CHANNEL_MODE!=='whatsapp')throw new ProviderError('channel_disabled');
    if(!this.config.META_GRAPH_VERSION || !this.config.META_ACCESS_TOKEN || !this.config.META_PHONE_NUMBER_ID)throw new ProviderError('meta_not_configured');
    return `https://graph.facebook.com/${this.config.META_GRAPH_VERSION}`;
  }
  private get headers() {return {authorization:`Bearer ${this.config.META_ACCESS_TOKEN}`};}
  async sendText(to: string, text: string, correlation: string) {
    if(this.config.CHANNEL_MODE!=='whatsapp')throw new ProviderError('channel_disabled');
    const allowed=allowedUsers(this.config);
    if(!this.config.WHATSAPP_SEND_ENABLED || allowed.length>0&&!allowed.includes(to))throw new ProviderError('send_denied');
    if(!this.config.WHATSAPP_PRICING_VALID_UNTIL || Date.parse(this.config.WHATSAPP_PRICING_VALID_UNTIL)<=Date.now())throw new ProviderError('pricing_expired');
    const endpoint=`${this.root}/${this.config.META_PHONE_NUMBER_ID}/messages`;
    try {
      const response=await this.request(endpoint,{method:'POST',headers:{...this.headers,'content-type':'application/json'},
        redirect:'error',signal:AbortSignal.timeout(this.config.PROVIDER_TIMEOUT_MS),
        body:JSON.stringify({messaging_product:'whatsapp',recipient_type:'individual',to:graphRecipient(to),type:'text',text:{body:text},biz_opaque_callback_data:correlation})});
      if(!response.ok)throw await graphFailure(response,'send');
      const result=z.object({messages:z.array(z.object({id:z.string().min(1).max(512)})).min(1)}).parse(await readJson(response));
      return result.messages[0]!.id;
    } catch(error) {
      if(error instanceof ProviderError)throw error;
      throw new ProviderError('meta_send_unknown',false,true);
    }
  }
  async downloadAudio(audio: Extract<IncomingMessage,{type:'audio'}>['audio']) {
    if(!/^\d+$/.test(audio.id))throw new ProviderError('invalid_media');
    try {
      const response=await this.request(`${this.root}/${audio.id}?phone_number_id=${this.config.META_PHONE_NUMBER_ID}`,{
        headers:this.headers,redirect:'error',signal:AbortSignal.timeout(this.config.PROVIDER_TIMEOUT_MS)});
      if(!response.ok)throw await graphFailure(response,'media_metadata');
      const media=mediaSchema.parse(await readJson(response));
      const url=new URL(media.url);
      // Exact host: never forward the bearer token to arbitrary URLs or redirects.
      if(url.protocol!=='https:' || url.hostname!=='lookaside.fbsbx.com' || url.port || url.username || url.password)throw new ProviderError('unsafe_media_url');
      const mime=media.mime_type.split(';')[0]!.trim().toLowerCase();
      if(!audioTypes.has(mime) || mime!==audio.mime_type.split(';')[0]!.trim().toLowerCase() || media.file_size>this.config.AUDIO_MAX_BYTES)throw new ProviderError('unsupported_audio');
      const download=await this.request(url,{headers:this.headers,redirect:'error',signal:AbortSignal.timeout(this.config.PROVIDER_TIMEOUT_MS)});
      if(!download.ok)throw await graphFailure(download,'media_download');
      const contentType=download.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase();
      if(contentType!==mime && contentType!=='application/octet-stream') {await download.body?.cancel();throw new ProviderError('invalid_media_type');}
      const bytes=await boundedBody(download,this.config.AUDIO_MAX_BYTES);
      if(bytes.length!==media.file_size)throw new ProviderError('invalid_media_size');
      for(const hash of [audio.sha256,media.sha256])if(hash && ![createHash('sha256').update(bytes).digest('base64'),createHash('sha256').update(bytes).digest('hex')].includes(hash))throw new ProviderError('invalid_media_hash');
      return {bytes,mime};
    } catch(error) {
      if(error instanceof ProviderError)throw error;
      throw new ProviderError('media_unavailable',true);
    }
  }
}
