import { readConfig } from '../../src/config.js';
import { createHmac } from 'node:crypto';
export const transportConfig=readConfig({CHANNEL_MODE:'whatsapp',DATABASE_URL:'postgres://test:test@localhost/test',
  META_APP_SECRET:'local-regression-secret',META_VERIFY_TOKEN:'local-regression-verify',META_WABA_ID:'100',META_PHONE_NUMBER_ID:'200',
  META_ACCESS_TOKEN:'fake-meta-token',META_GRAPH_VERSION:'v99.0',WHATSAPP_SEND_ENABLED:'true',WHATSAPP_BUDGET_MICROS:'100',
  WHATSAPP_SERVICE_MAX_COST_MICROS:'10',WHATSAPP_BUDGET_CURRENCY:'USD',WHATSAPP_PRICING_VALID_UNTIL:'2099-01-01T00:00:00Z',
  WHATSAPP_PRICING_SOURCE:'https://developers.facebook.com/docs/whatsapp/pricing/',TRANSCRIPTION_PROVIDER:'gemini',
  GEMINI_API_KEY:'fake-gemini-key',GEMINI_TRANSCRIPTION_MODEL:'fake-model'});
export function input(id:string,from='123456789',type='audio',media='300') {
  return {id,accountId:'100',phoneId:'200',payload:{id,from,type,timestamp:String(Math.floor(Date.now()/1000)),
    ...(type==='audio'?{audio:{id:media,mime_type:'audio/ogg; codecs=opus'}}:{text:{body:'synthetic private text'}})}};
}
export function envelope(messages:unknown[]=[],account='100',phone='200') {
  return JSON.stringify({object:'whatsapp_business_account',entry:[{id:account,changes:[{field:'messages',value:{metadata:{phone_number_id:phone},messages}}]}]});
}
export function signed(payload:string) {
  return {'content-type':'application/json','x-hub-signature-256':`sha256=${createHmac('sha256',transportConfig.META_APP_SECRET!).update(payload).digest('hex')}`};
}
