import { beforeEach,afterEach,expect,it,vi } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { adapter,migrate,seed,ownerA,ownerB,connection } from './helpers/database.js';
import { ConversationEngine,purgeConversationContext } from '../src/assistant/conversation.js';
import { HybridMemory,MemoryService } from '../src/assistant/memory.js';
import { DisabledInterpreter } from '../src/assistant/gemini.js';
import type { AssistantContext,NormalizedMessage,LlmPort,ActionPort } from '../src/assistant/contracts.js';
import { EventRepository } from '../src/repositories/events.js';
import { tick } from '../src/tasks/worker.js';
import { input,transportConfig } from './helpers/transport.js';
import { readConfig } from '../src/config.js';
import type { WhatsAppTransport } from '../src/providers/whatsapp.js';
import { LocalInterpreter } from '../src/assistant/simulator.js';
let pg:PGlite;
let contextA:AssistantContext,contextB:AssistantContext,laterA:AssistantContext;
const now=new Date('2026-10-29T22:00:00Z');
const message=(id:string,text:string,kind:'text'|'audio'='text'):NormalizedMessage=>({id,text,kind,receivedAt:now});
beforeEach(async()=>{
  pg=new PGlite();await migrate(pg);await seed(pg);
  const extra=await pg.query<{id:string}>(`INSERT INTO nexo.channel_identities(owner_id,connection_id,external_subject,verified_at)
    VALUES($1,$2,'123456780',now()) RETURNING id`,[ownerA,connection]);
  await pg.exec('INSERT INTO nexo.conversations(owner_id,identity_id) SELECT owner_id,id FROM nexo.channel_identities');
  const rows=(await pg.query<{id:string;owner_id:string;identity_id:string}>('SELECT * FROM nexo.conversations ORDER BY owner_id')).rows;
  const ctx=(row:typeof rows[number]):AssistantContext=>({userId:row.owner_id,identityId:row.identity_id,conversationId:row.id});
  contextA=ctx(rows.find(row=>row.owner_id===ownerA&&row.identity_id!==extra.rows[0]!.id)!);
  laterA=ctx(rows.find(row=>row.identity_id===extra.rows[0]!.id)!);
  contextB=ctx(rows.find(row=>row.owner_id===ownerB)!);
});
afterEach(async()=>{await pg.close();});

it('integrates preference learning, later conversation, correction and irreversible old-context suppression',async()=>{
  const memory=new HybridMemory({now:()=>now});
  const engine=new ConversationEngine(adapter(pg),new DisabledInterpreter(),undefined,{memory,now:()=>now});
  expect(await engine.respond(contextA,message('learn','Prefiero respuestas breves'))).toMatch(/breve/i);
  const service=new MemoryService(adapter(pg),memory,purgeConversationContext);
  expect((await service.retrieve(laterA,'hola')).some(row=>row.value==='breve')).toBe(true);
  expect(await engine.respond(laterA,message('correct','Corregí mi preferencia: prefiero respuestas detalladas'))).toMatch(/más detalle/i);
  expect((await service.retrieve(contextA,'hola')).map(row=>row.value)).toEqual(['detallado']);
  expect(await engine.respond(contextA,message('forget','Borrá mi preferencia de respuestas'))).toMatch(/borr/i);
  expect(await service.retrieve(laterA,'respuestas')).toEqual([]);
  await service.handle(contextA,{...message('old-summary','Prefiero respuestas detalladas'),receivedAt:new Date(now.getTime()-1000)});
  expect(await service.retrieve(contextA,'respuestas')).toEqual([]);
  expect(await service.retrieve(contextB,'respuestas')).toEqual([]);
});

it('uses the remembered preference in an actual later conversation response',async()=>{
  await pg.exec(`INSERT INTO nexo.usage_budgets(owner_id,metric,unit,limit_amount)
    VALUES(NULL,'llm_tokens','tokens',1000000),('${ownerA}','llm_tokens','tokens',1000000)`);
  const engine=new ConversationEngine(adapter(pg),new LocalInterpreter(),undefined,{memory:new HybridMemory({now:()=>now}),now:()=>now});
  await engine.respond(contextA,message('learn-style','Prefiero respuestas breves'));
  expect(await engine.respond(laterA,message('later-hi','hola'))).toBe('Hola. ¿En qué te ayudo?');
  await engine.respond(laterA,message('update-style','Corregí mi preferencia: prefiero respuestas detalladas'));
  expect(await engine.respond(contextA,message('later-hi2','hola'))).toBe('Hola, soy Nexo. ¿En qué te puedo ayudar hoy?');
});
it('answers memory questions naturally, removes a referenced preference and purges derived context across conversations',async()=>{
  await pg.exec(`INSERT INTO nexo.usage_budgets(owner_id,metric,unit,limit_amount)
    VALUES(NULL,'llm_tokens','tokens',1000000),('${ownerA}','llm_tokens','tokens',1000000)`);
  const memory=new HybridMemory({now:()=>now});const inputs:Parameters<LlmPort['interpret']>[0][]=[];const local=new LocalInterpreter();
  const llm:LlmPort={async interpret(input){inputs.push(structuredClone(input));return local.interpret(input);}};
  const engine=new ConversationEngine(adapter(pg),llm,undefined,{memory,now:()=>now});
  expect(await engine.respond(contextA,message('empty','¿Qué sabés de mí?'))).toContain('no tengo recuerdos');
  expect(await engine.respond(contextA,message('save','Recordá que prefiero respuestas cortas'))).toBe('Listo, voy a responderte de forma breve.');
  const listed=await engine.respond(contextA,message('preferences','¿Qué preferencias tenés guardadas?'));
  expect(listed).toContain('Preferís respuestas cortas.');expect(listed).not.toMatch(/response\.style|[0-9a-f]{8}-[0-9a-f-]{27,}/i);
  expect(await engine.respond(laterA,message('short-hi','hola'))).toBe('Hola. ¿En qué te ayudo?');
  expect(inputs.at(-1)!.memories).toEqual([{category:'preference',key:'response.style',value:'breve'}]);
  expect(await engine.respond(laterA,message('change','Ahora prefiero respuestas detalladas'))).toBe('Listo, desde ahora voy a responderte con más detalle.');
  expect(await engine.respond(contextA,message('detailed-hi','hola'))).toContain('soy Nexo');
  expect(await engine.respond(contextA,message('remove','Borrá esa preferencia'))).toBe('Listo, borré esa preferencia.');
  expect(await engine.respond(laterA,message('empty-again','¿Qué recordás ahora?'))).toContain('no tengo recuerdos');
  expect(await engine.respond(contextB,message('other-owner','¿Qué sabés de mí?'))).toContain('no tengo recuerdos');
  expect((await pg.query('SELECT * FROM nexo.assistant_memories WHERE owner_id=$1',[ownerA])).rows).toEqual([]);
  expect((await pg.query('SELECT input_text,reply_text FROM nexo.assistant_turns WHERE owner_id=$1 AND message_id=$2',[ownerA,'short-hi'])).rows[0]).toMatchObject({input_text:null,reply_text:null});
  expect(await engine.respond(laterA,message('after-forget','hola'))).toContain('soy Nexo');
  expect(inputs.at(-1)!.memories).toEqual([]);
});

it('routes normalized text/audio through the same conversational engine and persists only one reply per event',async()=>{
  const root=new EventRepository(adapter(pg));
  const memory=new HybridMemory();
  const engine=new ConversationEngine(adapter(pg),new DisabledInterpreter(),undefined,{memory});
  const sendText=vi.fn<WhatsAppTransport['sendText']>(async()=> 'simulated-send-id');
  const services={config:{...transportConfig,CONVERSATION_ENABLED:true},assistant:engine,
    transport:{sendText,downloadAudio:vi.fn(async()=>({bytes:Buffer.from('test'),mime:'audio/ogg'}))},
    transcriber:{transcribe:vi.fn(async()=> 'Prefiero respuestas breves')}};
  const text=input('integrated-text','123456789','text');
  text.payload={...text.payload,text:{body:'Prefiero respuestas breves'}};
  const audio=input('integrated-audio','987654321');
  await root.accept([text,audio]);await root.accept([text,audio]);
  await tick(root.forUser(ownerA),services);await tick(root.forUser(ownerB),services);
  expect(sendText).toHaveBeenCalledTimes(2);
  expect(sendText.mock.calls.every(call=>String(call[1]).includes('breve'))).toBe(true);
  const service=new MemoryService(adapter(pg),memory);
  expect((await service.retrieve(contextA,'respuestas')).map(row=>row.value)).toEqual(['breve']);
  expect((await service.retrieve(contextB,'respuestas')).map(row=>row.value)).toEqual(['breve']);
  await tick(root,services);expect(sendText).toHaveBeenCalledTimes(2);
});

it('rejects forged cross-user identities and conversations at both service boundaries',async()=>{
  const memory=new HybridMemory({now:()=>now});
  const engine=new ConversationEngine(adapter(pg),new DisabledInterpreter(),undefined,{memory,now:()=>now});
  const forged={...contextA,conversationId:contextB.conversationId};
  await expect(engine.respond(forged,message('forged','qué sabés de mí'))).rejects.toThrow();
  await expect(new MemoryService(adapter(pg),memory).retrieve(forged,'respuestas')).rejects.toThrow();
});

it('requires explicit enablement and excludes Gemini from verification-only mode',()=>{
  const base={DATABASE_URL:'postgres://test@localhost/test'};
  expect(readConfig(base).CONVERSATION_ENABLED).toBe(false);
  expect(()=>readConfig({...base,CONVERSATION_LLM_PROVIDER:'gemini'})).toThrow();
  expect(()=>readConfig({...base,CHANNEL_MODE:'verify_only',META_VERIFY_TOKEN:'synthetic-verify-token',CONVERSATION_ENABLED:'true'})).toThrow();
});

it('integrates a simulated draft, correction and duplicate confirmation with memory isolation',async()=>{
  const executed=vi.fn<ActionPort['execute']>(async()=>({text:'Evento simulado creado.'}));
  const llm:LlmPort={interpret:async request=>request.text.includes('cambiá')
    ? {kind:'correct',fields:{start:'2026-10-30T17:00:00-03:00'}}
    : {kind:'draft',draft:{type:'calendar.create',fields:{title:'Reunión de prueba',start:'2026-10-30T16:00:00-03:00',end:'2026-10-30T18:00:00-03:00'}}}};
  await pg.exec(`INSERT INTO nexo.usage_budgets(owner_id,metric,unit,limit_amount)
    VALUES(NULL,'llm_tokens','tokens',1000000),('${ownerA}','llm_tokens','tokens',1000000),('${ownerB}','llm_tokens','tokens',1000000)`);
  const engine=new ConversationEngine(adapter(pg),llm,{execute:executed},{memory:new HybridMemory({now:()=>now}),now:()=>now});
  expect(await engine.respond(contextA,message('draft','creá un evento'))).toMatch(/confirm|sí/i);
  expect(executed).not.toHaveBeenCalled();
  await engine.respond(contextA,message('edit','cambiá la hora'));
  expect(executed).not.toHaveBeenCalled();
  await engine.respond(contextB,message('other-yes','sí'));
  expect(executed).not.toHaveBeenCalled();
  await engine.respond(contextA,message('yes','sí'));
  await engine.respond(contextA,message('yes','sí'));
  await engine.respond(contextA,message('yes-again','sí'));
  expect(executed).toHaveBeenCalledTimes(1);
  expect(executed.mock.calls[0]![1].fields.start).toBe('2026-10-30T17:00:00-03:00');
});
