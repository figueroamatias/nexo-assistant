import assert from 'node:assert/strict';
import type { Database } from '../src/providers/database.js';
import { asUser } from '../src/providers/database.js';
import { ConversationEngine,purgeConversationContext } from '../src/assistant/conversation.js';
import { HybridMemory,MemoryService } from '../src/assistant/memory.js';
import { LocalInterpreter,SimulatedActions } from '../src/assistant/simulator.js';
import type { AssistantContext } from '../src/assistant/contracts.js';
import { UserAdministration } from '../src/services/users.js';

/** Called only by the disposable-cluster harness; no environment or connection creation. */
export async function verifyStage34Local(admin:Database,runtime:Database) {
  const a='00000000-0000-4000-8000-000000003401',b='00000000-0000-4000-8000-000000003402';
  const connection='00000000-0000-4000-8000-000000003403';
  await admin.query("INSERT INTO nexo.users(id,display_name) VALUES($1,'Stage34 A'),($2,'Stage34 B')",[a,b]);
  await admin.query('INSERT INTO nexo.assistant_settings(owner_id) VALUES($1),($2)',[a,b]);
  await admin.query(`INSERT INTO nexo.channel_connections(id,channel,external_account_id,external_endpoint_id,status)
    VALUES($1,'local','stage34','stage34','active')`,[connection]);
  const identities=(await admin.query(`INSERT INTO nexo.channel_identities(owner_id,connection_id,external_subject,verified_at)
    VALUES($1,$3,'stage34-a',now()),($1,$3,'stage34-later',now()),($2,$3,'stage34-b',now()) RETURNING id,owner_id,external_subject`,[a,b,connection])).rows;
  const contexts:Record<string,AssistantContext>={};
  for(const i of identities) {
    const c=(await admin.query('INSERT INTO nexo.conversations(owner_id,identity_id) VALUES($1,$2) RETURNING id',[i.owner_id,i.id])).rows[0]!;
    contexts[String(i.external_subject)]={userId:String(i.owner_id),identityId:String(i.id),conversationId:String(c.id)};
  }
  const administration=new UserAdministration(admin);
  await administration.setBudget(null,'llm_tokens','tokens',1000000);
  await administration.setBudget(a,'llm_tokens','tokens',100000);
  await administration.setBudget(b,'llm_tokens','tokens',100000);
  await assert.rejects(new UserAdministration(runtime).setBudget(a,'llm_tokens','tokens',1000000),/operator_required/);
  const ca=contexts['stage34-a']!,later=contexts['stage34-later']!,cb=contexts['stage34-b']!;
  let clock=Date.now();
  const now=()=>new Date(clock);
  const memory=new HybridMemory({now}),service=new MemoryService(runtime,memory,purgeConversationContext),actions=new SimulatedActions();
  const engine=new ConversationEngine(runtime,new LocalInterpreter(),actions,{memory,llmBudgetTokens:32768,now});
  let sequence=0;
  const say=(ctx:AssistantContext,text:string)=>{
    clock+=10;
    return engine.respond(ctx,{id:`stage34-${++sequence}`,text,kind:'text',receivedAt:now()});
  };
  await say(ca,'Prefiero respuestas breves');
  assert.ok((await service.retrieve(later,'hola')).some(row=>row.value==='breve'));
  assert.equal((await service.retrieve(cb,'hola')).length,0);
  await say(later,'Corregí mi preferencia: prefiero respuestas detalladas');
  assert.deepEqual((await service.retrieve(ca,'hola')).map(row=>row.value),['detallado']);
  await say(ca,'Borrá mi preferencia de respuestas');
  assert.equal((await service.retrieve(later,'hola')).length,0);
  // Same owner, different conversations: corrections/purge must not invert row-lock order.
  await say(ca,'Recordá que prefiero respuestas breves');
  await say(ca,'creá un evento "Borrador A" mañana a las 10 por 1 hora');
  await say(later,'creá un evento "Borrador B" mañana a las 10 por 1 hora');
  assert.equal((await admin.query("SELECT count(*)::int AS n FROM nexo.assistant_operations WHERE owner_id=$1 AND status='pending'",[a])).rows[0]!.n,2);
  await Promise.all([say(ca,'Recordá que prefiero respuestas detalladas'),say(later,'Recordá que prefiero respuestas detalladas')]);
  assert.deepEqual((await service.retrieve(ca,'hola')).map(row=>row.value),['detallado']);
  assert.equal((await admin.query("SELECT count(*)::int AS n FROM nexo.assistant_operations WHERE owner_id=$1 AND (status='pending' OR draft<>'{}'::jsonb)",[a])).rows[0]!.n,0);
  assert.equal((await admin.query('SELECT count(*)::int AS n FROM nexo.assistant_turns WHERE owner_id=$1 AND input_text IS NOT NULL',[a])).rows[0]!.n,0);
  await say(ca,'Borrá todos mis recuerdos');
  await assert.rejects(service.retrieve({...ca,conversationId:cb.conversationId},'hola'));
  await asUser(runtime,a,async client=>{
    assert.equal((await client.query('SELECT * FROM nexo.assistant_memories WHERE owner_id=$1',[b])).rows.length,0);
    assert.equal((await client.query('SELECT * FROM nexo.assistant_turns WHERE owner_id=$1',[b])).rows.length,0);
    assert.equal((await client.query('SELECT * FROM nexo.assistant_operations WHERE owner_id=$1',[b])).rows.length,0);
  });
  console.log('PASS PostgreSQL stages3-4 memory: runtime role, later conversation, correction, deletion, cross-owner denial');
  const draft=await say(ca,'creá un evento "Prueba local" mañana a las 10 por 1 hora');
  assert.match(draft,/confirm|sí/i);
  const confirmation={id:'stage34-duplicate-confirm',text:'sí',kind:'text' as const,receivedAt:new Date()};
  const confirmations=await Promise.all([engine.respond(ca,confirmation),engine.respond(ca,confirmation)]);
  assert.ok(confirmations.every(text=>typeof text==='string'));
  const operations=(await admin.query("SELECT status FROM nexo.assistant_operations WHERE owner_id=$1 AND status='succeeded'",[a])).rows;
  assert.equal(operations.length,1);
  assert.equal(actions.executions.length,1);
  assert.equal((await admin.query("SELECT count(*)::int AS n FROM nexo.assistant_turns WHERE owner_id=$1 AND message_id='stage34-duplicate-confirm'",[a])).rows[0]!.n,1);
  await assert.rejects(engine.respond({...ca,conversationId:cb.conversationId},{id:'stage34-cross',text:'sí',kind:'text',receivedAt:new Date()}));
  console.log('PASS PostgreSQL stages3-4 confirmation: concurrent duplicate confirmation, durable action state and cross-conversation denial');
}
