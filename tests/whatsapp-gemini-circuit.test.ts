import { afterEach,beforeEach,expect,it,vi } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { adapter,migrate,ownerA,seed } from './helpers/database.js';
import { envelope,input,signed,transportConfig } from './helpers/transport.js';
import { EventRepository } from '../src/repositories/events.js';
import { buildApp } from '../src/routes/app.js';
import { tick,type WorkerServices } from '../src/tasks/worker.js';
import { ConversationEngine } from '../src/assistant/conversation.js';
import { HybridMemory } from '../src/assistant/memory.js';
import { GeminiInterpreter } from '../src/assistant/gemini.js';
import type { LlmInput } from '../src/assistant/contracts.js';
import type { WhatsAppTransport } from '../src/providers/whatsapp.js';

let pg:PGlite;
let app:ReturnType<typeof buildApp>;
let root:EventRepository;
const config={...transportConfig,TRANSCRIPTION_PROVIDER:'disabled' as const,CONVERSATION_ENABLED:true,
  CONVERSATION_LLM_PROVIDER:'gemini' as const,GEMINI_CONVERSATION_MODEL:'gemini-3.5-flash-lite',
  WHATSAPP_ALLOWED_USER:'123456789'};

beforeEach(async()=>{
  pg=new PGlite();await migrate(pg);await seed(pg);
  await pg.query(`INSERT INTO nexo.usage_budgets(owner_id,metric,unit,limit_amount)
    VALUES(NULL,'llm_tokens','tokens',100000),($1,'llm_tokens','tokens',100000)`,[ownerA]);
  root=new EventRepository(adapter(pg));app=buildApp(config,root,false);
});
afterEach(async()=>{await app.close();await pg.close();});

const result=(value:unknown,status=200)=>new Response(JSON.stringify({candidates:[{finishReason:'STOP',
  content:{parts:[{text:JSON.stringify(value)}]}}]}),{status});
function services(fetcher:typeof fetch) {
  let outbound=0;
  const sendText=vi.fn<WhatsAppTransport['sendText']>(async()=>`wamid.synthetic.${++outbound}`);
  const assistant=new ConversationEngine(adapter(pg),new GeminiInterpreter({apiKey:'synthetic-gemini-key',
    model:'gemini-3.5-flash-lite',timeoutMs:15000,maxOutputTokens:768,fetch:fetcher}),undefined,{memory:new HybridMemory()});
  const worker:WorkerServices={config,assistant,transport:{sendText,
    downloadAudio:async()=>{throw new Error('unexpected_audio');}},
    transcriber:{transcribe:async()=>{throw new Error('unexpected_transcription');}}};
  return {worker,sendText};
}
async function post(id:string,body:string,from='123456789') {
  const payload=envelope([{id,from,type:'text',text:{body},timestamp:String(Math.floor(Date.now()/1000))}]);
  return app.inject({method:'POST',url:'/webhooks/meta',headers:signed(payload),payload});
}

it('routes signed Meta text through queue, Gemini, memory and one simulated reply per message',async()=>{
  const seen:LlmInput[]=[];
  const fetcher=vi.fn<typeof fetch>(async(_url,options)=>{
    const request=JSON.parse(String(options?.body)) as {contents:Array<{parts:Array<{text:string}>}>};
    const context=JSON.parse(request.contents[0]!.parts[0]!.text) as LlmInput;
    seen.push(context);
    return result({kind:'reply',text:context.memories.some(m=>m.value==='breve')
      ?'Vamos paso a paso.':'Hola, soy Nexo. ¿En qué te ayudo?'});
  });
  const {worker,sendText}=services(fetcher);
  expect((await app.inject({method:'GET',url:'/webhooks/meta?hub.mode=subscribe&hub.verify_token=local-regression-verify&hub.challenge=ok'})).body).toBe('ok');
  const forged=envelope([input('forged','123456789','text').payload]);
  expect((await app.inject({method:'POST',url:'/webhooks/meta',headers:{...signed(forged),'x-hub-signature-256':'sha256='+'0'.repeat(64)},payload:forged})).statusCode).toBe(401);
  expect((await post('foreign','Hola','987654321')).statusCode).toBe(200);
  expect((await pg.query('SELECT id FROM nexo.incoming_events')).rows).toHaveLength(0);

  expect((await post('hello','Hola Nexo')).statusCode).toBe(200);
  expect((await post('hello','Hola Nexo')).statusCode).toBe(200);
  await tick(root,worker);
  expect(sendText).toHaveBeenCalledTimes(1);
  expect(sendText.mock.calls[0]![0]).toBe('123456789');
  expect(sendText.mock.calls[0]![1]).toMatch(/Hola, soy Nexo/);

  expect((await post('remember','Recordá que prefiero respuestas cortas')).statusCode).toBe(200);
  await tick(root,worker);
  expect(sendText).toHaveBeenCalledTimes(2);
  expect(fetcher).toHaveBeenCalledTimes(1);

  expect((await post('follow-up','Ayudame a ordenar mis tareas')).statusCode).toBe(200);
  await tick(root,worker);await tick(root,worker);
  expect(sendText).toHaveBeenCalledTimes(3);
  expect(sendText.mock.calls[2]![1]).toBe('Vamos paso a paso.');
  expect(fetcher).toHaveBeenCalledTimes(2);
  expect(seen[1]!.memories).toContainEqual({category:'preference',key:'response.style',value:'breve'});
  expect((await pg.query('SELECT id FROM nexo.outgoing_messages')).rows).toHaveLength(3);
});

it('turns a simulated Gemini outage into one safe WhatsApp reply without leaking provider details',async()=>{
  const fetcher=vi.fn<typeof fetch>(async()=>new Response('synthetic private provider detail',{status:503}));
  const {worker,sendText}=services(fetcher);
  await post('provider-outage','Hola Nexo');await post('provider-outage','Hola Nexo');
  await tick(root,worker);await tick(root,worker);
  expect(fetcher).toHaveBeenCalledTimes(2);
  expect(sendText).toHaveBeenCalledTimes(1);
  const reply=String(sendText.mock.calls[0]![1]);
  expect(reply).toMatch(/No pude interpretar/);
  expect(reply).not.toMatch(/provider|503|synthetic private/i);
  const traces=(await pg.query("SELECT code FROM nexo.technical_traces WHERE code LIKE 'llm_%'")).rows;
  expect(traces).toEqual([{code:'llm_provider_unavailable'}]);
});
