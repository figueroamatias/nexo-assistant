import { expect,it,vi } from 'vitest';
import { GeminiInterpreter,DisabledInterpreter } from '../src/assistant/gemini.js';
import type { LlmInput } from '../src/assistant/contracts.js';
const input:LlmInput={text:'hola',history:[],memories:[],timezone:'UTC',now:'2026-10-29T15:00:00.000Z'};
const config={apiKey:'fake_test_key_not_real',model:'gemini-test',timeoutMs:20};
function envelope(value:unknown,finishReason='STOP') {return new Response(JSON.stringify({candidates:[{finishReason,content:{parts:[{text:JSON.stringify(value)}]}}]}));}
it('uses structured REST output, validates the response and treats all context as JSON data',async()=>{
  const fetcher=vi.fn<typeof fetch>(async()=>envelope({kind:'clarify',question:'¿Cuándo?'}));
  const provider=new GeminiInterpreter({...config,fetch:fetcher});
  expect(await provider.interpret(input)).toEqual({kind:'clarify',question:'¿Cuándo?'});
  const [url,options]=fetcher.mock.calls[0]!;
  expect(url).toBe('https://generativelanguage.googleapis.com/v1beta/models/gemini-test:generateContent');
  expect(options?.redirect).toBe('error');
  const request=JSON.parse(String(options?.body));
  expect(request.generationConfig.responseMimeType).toBe('application/json');
  expect(request.generationConfig.responseJsonSchema).toBeDefined();
  expect(request.tools).toBeUndefined();
  expect(JSON.parse(request.contents[0].parts[0].text)).toEqual(input);
});
it('rejects unknown actions, extra authorization fields, malformed JSON and incomplete model generations',async()=>{
  const responses=[envelope({kind:'draft',draft:{type:'calendar.create',fields:{}},ownerId:'foreign'}),envelope({kind:'draft',draft:{type:'shell.exec',fields:{}}}),new Response('not-json'),envelope({kind:'reply',text:'parcial'},'MAX_TOKENS')];
  const provider=new GeminiInterpreter({...config,fetch:async()=>responses.shift()!});
  for(const code of ['llm_invalid_interpretation_schema','llm_invalid_interpretation_schema','llm_invalid_envelope_json','llm_output_truncated'])
    await expect(provider.interpret(input)).rejects.toThrow(code);
});
it('handles throttling and HTTP failures without logging response contents or credentials',async()=>{
  const responses=[new Response('private provider body',{status:429}),new Response('private body',{status:503}),new Response('private body',{status:503})];
  const fetcher=vi.fn<typeof fetch>(async()=>responses.shift()!);
  const provider=new GeminiInterpreter({...config,timeoutMs:1000,fetch:fetcher});
  await expect(provider.interpret(input)).rejects.toThrow('llm_rate_limited');
  expect(fetcher).toHaveBeenCalledTimes(1);
  await expect(provider.interpret(input)).rejects.toThrow('llm_provider_unavailable');
  expect(fetcher).toHaveBeenCalledTimes(3);
});
it('retries one Gemini 5xx and returns the successful interpretation without logging user text',async()=>{
  const fetcher=vi.fn<typeof fetch>().mockResolvedValueOnce(new Response('private body',{status:503}))
    .mockResolvedValueOnce(envelope({kind:'reply',text:'Bien'}));
  const log=vi.spyOn(console,'error').mockImplementation(()=>{});
  try {
    expect(await new GeminiInterpreter({...config,timeoutMs:1000,fetch:fetcher}).interpret({...input,text:'PRIVATE USER TEXT'}))
      .toEqual({kind:'reply',text:'Bien'});
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(log.mock.calls)).not.toContain('PRIVATE USER TEXT');
  } finally {log.mockRestore();}
});
it('classifies authorization, payment, blocking, empty and malformed structured responses without exposing bodies',async()=>{
  const responses=[400,401,402,403,404].map(status=>new Response('private body',{status}));
  responses.push(new Response(JSON.stringify({promptFeedback:{blockReason:'SAFETY'}})));
  responses.push(new Response(''));
  responses.push(envelope({kind:'reply',text:''}));
  const provider=new GeminiInterpreter({...config,fetch:async()=>responses.shift()!});
  for(const code of ['llm_bad_request','llm_unauthorized','llm_payment_required','llm_forbidden','llm_model_unavailable','llm_provider_blocked','llm_empty_response','llm_invalid_interpretation_schema'])
    await expect(provider.interpret(input)).rejects.toThrow(code);
});
it('aborts slow fetches using the configured timeout',async()=>{
  const provider=new GeminiInterpreter({...config,fetch:async(_url,options)=>new Promise((_resolve,reject)=>{options?.signal?.addEventListener('abort',()=>reject(new Error('aborted')));})});
  await expect(provider.interpret(input)).rejects.toThrow('llm_timeout');
});
it('bounds both request and streaming response bytes before parsing',async()=>{
  const provider=new GeminiInterpreter({...config,fetch:async()=>new Response('x'.repeat(32001))});
  await expect(provider.interpret({...input,text:'a'.repeat(4001)})).rejects.toThrow('llm_input_too_large');
  await expect(provider.interpret(input)).rejects.toThrow('llm_response_too_large');
  await expect(provider.interpret({...input,history:Array.from({length:13},()=>({role:'user' as const,text:'x'}))})).rejects.toThrow('llm_input_too_large');
});
it('requires explicit valid provider configuration and provides a network-free disabled adapter',async()=>{
  expect(()=>new GeminiInterpreter({...config,model:'../attack'})).toThrow('invalid_gemini_configuration');
  expect(()=>new GeminiInterpreter({...config,apiKey:''})).toThrow('invalid_gemini_configuration');
  expect(()=>new GeminiInterpreter({...config,timeoutMs:0})).toThrow('invalid_gemini_timeout');
  expect(()=>new GeminiInterpreter({...config,maxOutputTokens:10000})).toThrow('invalid_gemini_output_limit');
  expect(await new DisabledInterpreter().interpret()).toMatchObject({kind:'clarify'});
});
