export class ProviderError extends Error {
  constructor(public code: string, public retryable=false, public ambiguous=false, public retryAfterSeconds=0,
    public graph?:{code:number;subcode?:number;transient?:boolean}) {
    super(code);
  }
}
const diagnosticCodes=new Set([
  'channel_disabled','meta_not_configured','send_denied','pricing_expired','meta_rate_limit','meta_send_transient',
  'meta_send_unknown','meta_send_rejected','send_result_unknown','invalid_media','media_metadata_failed',
  'unsafe_media_url','unsupported_audio','media_download_failed','invalid_media_type','invalid_media_size',
  'invalid_media_hash','media_unavailable','response_too_large','empty_response','transcription_disabled',
  'transcription_not_authorized','transcription_format_unsupported','transcription_rejected','transcription_rate_limited','transcription_incomplete',
  'transcription_empty_or_large','transcription_unavailable','usage_limit_exhausted','processing_unavailable',
]);
// Only internal categories and bounded numeric provider codes may reach storage/logs.
export function technicalCode(error:ProviderError) {
  const code=diagnosticCodes.has(error.code)?error.code:'processing_unavailable';
  const number=(value:unknown)=>typeof value==='number'&&Number.isInteger(value)&&value>=0&&value<=2147483647;
  return code+(number(error.graph?.code)?`:g${error.graph!.code}`:'')+
    (number(error.graph?.subcode)?`:s${error.graph!.subcode}`:'');
}
export type ProcessingStage='authorization'|'quota'|'download'|'transcription'|'processing';
export function processingDiagnostic(stage:ProcessingStage,error:ProviderError,attempt:number) {
  const disposition=error.retryable?(attempt>=5?'exhausted':'retryable'):'permanent';
  return `${stage}:${disposition}:${technicalCode(error)}`;
}
export function retryAfterSeconds(response:Response) {
  const value=response.headers.get('retry-after');if(!value)return 0;
  const seconds=Number(value);
  return Math.min(86400,Math.max(0,Number.isFinite(seconds)?seconds:Math.ceil((Date.parse(value)-Date.now())/1000)||0));
}
export async function boundedBody(response: Response, max: number): Promise<Buffer> {
  if(Number(response.headers.get('content-length'))>max) {await response.body?.cancel();throw new ProviderError('response_too_large');}
  const chunks: Uint8Array[]=[];let size=0;
  if(!response.body) throw new ProviderError('empty_response');
  const reader=response.body.getReader();
  try {for(;;) {const {done,value}=await reader.read();if(done)break;size+=value.length;
    if(size>max)throw new ProviderError('response_too_large');chunks.push(value);
  }} finally {await reader.cancel();reader.releaseLock();}
  return Buffer.concat(chunks);
}
export async function readJson(response: Response): Promise<unknown> {
  return JSON.parse((await boundedBody(response,1024*1024)).toString('utf8'));
}
