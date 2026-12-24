import { it,expect,vi,afterEach } from 'vitest';
import { CloudApi } from '../src/providers/whatsapp.js';
import { GeminiTranscriber } from '../src/providers/transcription.js';
import { ProviderError,technicalCode } from '../src/providers/errors.js';
import { transportConfig as config } from './helpers/transport.js';
afterEach(()=>vi.restoreAllMocks());
const graph=(status:number,code=130429,transient?:boolean,headers?:HeadersInit)=>Response.json({error:{code,error_subcode:42,is_transient:transient,
  message:'PRIVATE PROVIDER MESSAGE',error_data:{details:'PRIVATE DETAIL'}}},{status,headers});
it('recovers an explicit HTTP 400 transient rejection and keeps only safe Graph codes',async()=>{
  const request=vi.fn<typeof fetch>().mockResolvedValue(graph(400,130429,true,{'retry-after':'30'}));
  const error=await new CloudApi(config,request).sendText('123456789','synthetic','id').catch(e=>e as ProviderError);
  expect(error).toMatchObject({code:'meta_send_transient',retryable:true,ambiguous:false,retryAfterSeconds:30,graph:{code:130429,subcode:42,transient:true}});
  expect(technicalCode(error as ProviderError)).toBe('meta_send_transient:g130429:s42');
  expect(JSON.stringify(error)).not.toContain('PRIVATE');
});
it.each([{status:400,code:131026,transient:false},{status:400,code:190,transient:true},{status:400,code:10,transient:true},
  {status:400,code:100,transient:true},{status:400,code:131031,transient:true},{status:401,code:130429,transient:true},
  {status:403,code:130429,transient:true}])('does not retry permanent/auth/permission/configuration rejection $status/$code',async({status,code,transient})=>{
  const client=new CloudApi(config,vi.fn<typeof fetch>().mockResolvedValue(graph(status,code,transient)));
  await expect(client.sendText('123456789','synthetic','id')).rejects.toMatchObject({code:'meta_send_rejected',retryable:false,ambiguous:false});
});
it('honors bounded Retry-After seconds and dates for explicit 429 rejections',async()=>{
  const now=Date.parse('2026-10-28T12:00:00Z');vi.spyOn(Date,'now').mockReturnValue(now);
  for(const [header,seconds] of [['25',25],['Wed, 28 Oct 2026 12:01:00 GMT',60],['invalid',0],['999999',86400]] as const) {
    const client=new CloudApi(config,vi.fn<typeof fetch>().mockResolvedValue(graph(429,130429,true,{'retry-after':header})));
    await expect(client.sendText('123456789','synthetic','id')).rejects.toMatchObject({retryable:true,ambiguous:false,retryAfterSeconds:seconds});
  }
});
it.each([400,503])('keeps malformed HTTP %i errors safe and POST 5xx ambiguous',async status=>{
  const client=new CloudApi(config,vi.fn<typeof fetch>().mockResolvedValue(new Response('PRIVATE MALFORMED ERROR',{status})));
  await expect(client.sendText('123456789','synthetic','id')).rejects.toMatchObject({retryable:false,ambiguous:status>=500});
});
it('does not replay a POST 5xx even when its body says transient',async()=>{
  await expect(new CloudApi(config,vi.fn<typeof fetch>().mockResolvedValue(graph(503,2,true))).sendText('123456789','synthetic','id'))
    .rejects.toMatchObject({code:'meta_send_unknown',retryable:false,ambiguous:true});
});
it.each([400,429,503])('retries safe media metadata GET HTTP %i failures with sanitized details',async status=>{
  const request=vi.fn<typeof fetch>().mockResolvedValue(graph(status,130429,true,{'retry-after':'12'}));
  await expect(new CloudApi(config,request).downloadAudio({id:'300',mime_type:'audio/ogg'}))
    .rejects.toMatchObject({code:'media_metadata_failed',retryable:true,ambiguous:false,retryAfterSeconds:12});
});
it('does not retry authentication failures on media GETs and refreshes expired media URLs on 404',async()=>{
  const request=vi.fn<typeof fetch>().mockResolvedValueOnce(graph(400,190,true));
  const client=new CloudApi(config,request);
  await expect(client.downloadAudio({id:'300',mime_type:'audio/ogg'})).rejects.toMatchObject({retryable:false});
  request.mockResolvedValueOnce(Response.json({url:'https://lookaside.fbsbx.com/audio',mime_type:'audio/ogg',file_size:3}))
    .mockResolvedValueOnce(new Response('',{status:404}));
  await expect(client.downloadAudio({id:'300',mime_type:'audio/ogg'})).rejects.toMatchObject({code:'media_download_failed',retryable:true});
});
it('honors Retry-After for recoverable transcription 5xx and blocks real HTTP in tests',async()=>{
  await expect(new GeminiTranscriber(config,vi.fn<typeof fetch>().mockResolvedValue(new Response('',{status:503,headers:{'retry-after':'15'}})))
    .transcribe(Buffer.from('synthetic'),'audio/ogg')).rejects.toMatchObject({retryable:true,retryAfterSeconds:15});
  await expect(fetch('https://example.invalid/forbidden')).rejects.toThrow('external_network_forbidden_in_tests');
});
it('sends Argentine wa_id 549 recipients to Graph as 54 without changing other numbers',async()=>{
  const request=vi.fn<typeof fetch>().mockImplementation(async()=>Response.json({messages:[{id:'wamid.synthetic'}]}));
  const ar={...config,WHATSAPP_ALLOWED_USER:'5493510000000',WHATSAPP_ALLOWED_USERS:undefined};
  await expect(new CloudApi(ar,request).sendText('5493510000000','synthetic','id')).resolves.toBe('wamid.synthetic');
  expect(JSON.parse(String(request.mock.calls[0]![1]!.body)).to).toBe('543510000000');
  const other={...config,WHATSAPP_ALLOWED_USER:'123456789',WHATSAPP_ALLOWED_USERS:undefined};
  await new CloudApi(other,request).sendText('123456789','synthetic','id');
  expect(JSON.parse(String(request.mock.calls[1]![1]!.body)).to).toBe('123456789');
  await expect(new CloudApi(ar,request).sendText('543510000000','synthetic','id')).rejects.toMatchObject({code:'send_denied'});
});
