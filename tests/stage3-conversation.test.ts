import { afterAll,beforeAll,beforeEach,expect,it,vi } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { adapter,migrate,seed,ownerA,ownerB } from './helpers/database.js';
import { ConversationEngine } from '../src/assistant/conversation.js';
import { LocalInterpreter,SimulatedActions } from '../src/assistant/simulator.js';
import { DisabledInterpreter } from '../src/assistant/gemini.js';
import { asUser } from '../src/providers/database.js';
import type { ActionPort,AssistantContext,Interpretation,LlmInput,LlmPort,MemoryPort } from '../src/assistant/contracts.js';
import { localIso } from '../src/automations/time.js';
let db:PGlite;let a:AssistantContext;let b:AssistantContext;let clock:Date;
const now=()=>clock;
const full={type:'calendar.create' as const,fields:{title:'Reunión',start:'2026-11-01T10:00:00-03:00',end:'2026-11-01T11:00:00-03:00'}};
const message=(id:string,text:string,kind:'text'|'audio'='text')=>({id,text,kind,receivedAt:now()});
const fake=(intent:Interpretation):LlmPort=>({interpret:vi.fn(async()=>intent)});
const engine=(llm:LlmPort,actions?:ActionPort,memory?:MemoryPort)=>new ConversationEngine(adapter(db),llm,actions,{now,llmBudgetTokens:100,memory});
const pendingId=async(owner:string)=>String((await asUser(adapter(db),owner,client=>client.query('SELECT id FROM nexo.assistant_operations WHERE owner_id=$1 AND status=\'pending\'',[owner]))).rows[0]!.id);
beforeAll(async()=>{
  db=new PGlite();await migrate(db);await seed(db);
  await db.exec(`INSERT INTO nexo.usage_budgets(owner_id,metric,unit,limit_amount) SELECT owner_id,'llm_tokens','tokens',100000 FROM (VALUES(NULL::uuid),('${ownerA}'::uuid),('${ownerB}'::uuid)) owners(owner_id)`);
  const ids=await db.query<{owner_id:string;id:string}>('SELECT owner_id,id FROM nexo.channel_identities ORDER BY owner_id');
  const conversations=await db.query<{owner_id:string;id:string;identity_id:string}>('INSERT INTO nexo.conversations(owner_id,identity_id) SELECT owner_id,id FROM nexo.channel_identities RETURNING owner_id,id,identity_id');
  a={userId:ownerA,identityId:ids.rows[0]!.id,conversationId:conversations.rows.find(c=>c.owner_id===ownerA)!.id};
  b={userId:ownerB,identityId:ids.rows[1]!.id,conversationId:conversations.rows.find(c=>c.owner_id===ownerB)!.id};
});
beforeEach(async()=>{
  clock=new Date('2026-10-29T15:00:00Z');
  await db.exec('RESET ROLE; DELETE FROM nexo.assistant_turns; DELETE FROM nexo.assistant_operations; DELETE FROM nexo.usage_reservations; UPDATE nexo.usage_budgets SET allocated_amount=0,limit_amount=100000; UPDATE nexo.channel_identities SET status=\'active\'; SET ROLE nexo_runtime');
});
afterAll(async()=>{await db.close();});

it('persists incomplete multi-turn drafts, asks one essential question, corrects without LLM and explicitly confirms once',async()=>{
  const llm=new LocalInterpreter();const spy=vi.spyOn(llm,'interpret');const actions=new SimulatedActions();const service=engine(llm,actions);
  expect(await service.respond(a,message('one','creá un evento'))).toContain('¿Cuál es el título?');
  expect(await service.respond(a,message('two','Reunión de equipo'))).toContain('¿Cuándo empieza?');
  expect(await service.respond(a,message('three','2026-11-01T10:00:00-03:00'))).toContain('¿Cuándo termina?');
  expect(await service.respond(a,message('four','2026-11-01T11:00:00-03:00'))).toContain('¿Lo confirmás?');
  expect(actions.executions).toHaveLength(0);
  expect(await service.respond(a,message('five','cambiá el título a Reunión semanal'))).toContain('Reunión semanal');
  expect(spy).toHaveBeenCalledTimes(4);
  expect(await service.respond(a,message('confirm','sí'))).toContain('simulé la creación del evento');
  expect(await service.respond(a,message('confirm','sí'))).toContain('simulé la creación del evento');
  expect(await service.respond(a,message('again','sí'))).toContain('nada pendiente');
  expect(actions.executions).toHaveLength(1);
  expect(actions.executions[0]!.draft.fields.title).toBe('Reunión semanal');
});
it('preserves scoped recent context, local time (never UTC) and configured timezone for references',async()=>{
  const inputs:LlmInput[]=[];const llm:LlmPort={async interpret(input){inputs.push(input);return inputs.length===1?{kind:'draft',draft:full}:{kind:'correct',fields:{title:'Ese evento corregido'}};}};
  const service=engine(llm);
  await service.respond(a,message('one','creá el evento'));
  await service.respond(a,message('two','cambiá ese evento'));
  expect(inputs[1]!.pending).toEqual(full);
  expect(inputs[1]!.history[0]).toEqual({role:'user',text:'creá el evento'});
  expect(inputs[1]!.now).toBe(localIso(clock,'America/Argentina/Cordoba'));expect(inputs[1]!.now.endsWith('Z')).toBe(false);expect(inputs[1]!.timezone).toBe('America/Argentina/Cordoba');
  expect(inputs[1]!.history.some(h=>h.text.includes('Ese evento'))).toBe(false);
});
it('routes natural time corrections to interpretation and previews the updated start/end',async()=>{
  const llm=new LocalInterpreter();const spy=vi.spyOn(llm,'interpret');const actions=new SimulatedActions();const service=engine(llm,actions);
  await service.respond(a,message('one','creá un evento "Equipo" mañana a las 10 por 1 hora'));
  const reply=await service.respond(a,message('two','cambiá la hora a las 17'));
  expect(reply).toContain('Inicio: 30/10/2026, 17:00 (America/Argentina/Cordoba)');expect(reply).toContain('Fin: 30/10/2026, 18:00 (America/Argentina/Cordoba)');expect(spy).toHaveBeenCalledTimes(2);expect(actions.executions).toHaveLength(0);
});
it('shows each owner the same instant in their own timezone without changing the stored action',async()=>{
  const actions=new SimulatedActions();const service=engine(fake({kind:'draft',draft:full}),actions);
  await asUser(adapter(db),ownerB,client=>client.query("UPDATE nexo.assistant_settings SET timezone='Europe/Madrid' WHERE owner_id=$1",[ownerB]));
  try {
    const previewA=await service.respond(a,message('zone-a','creá evento'));
    const previewB=await service.respond(b,message('zone-b','creá evento'));
    expect(previewA).toContain('Inicio: 01/11/2026, 10:00 (America/Argentina/Cordoba)');
    expect(previewB).toContain('Inicio: 01/11/2026, 14:00 (Europe/Madrid)');
    expect(previewA).toContain('Título: Reunión');expect(previewB).toContain('Preparé una propuesta para crear un evento');
    expect(previewA).not.toContain('2026-11-01T10:00:00-03:00');
    expect(actions.executions).toHaveLength(0);
    const stored=await asUser(adapter(db),ownerA,client=>client.query('SELECT draft FROM nexo.assistant_operations WHERE owner_id=$1 AND conversation_id=$2',[ownerA,a.conversationId]));
    expect((stored.rows[0]!.draft as typeof full).fields.start).toBe(full.fields.start);
  } finally {
    await asUser(adapter(db),ownerB,client=>client.query("UPDATE nexo.assistant_settings SET timezone='America/Argentina/Cordoba' WHERE owner_id=$1",[ownerB]));
  }
});
it('never executes an LLM-inferred confirmation or an ambiguous approval',async()=>{
  const llm=fake({kind:'draft',draft:full});const actions=new SimulatedActions();const service=engine(llm,actions);
  await service.respond(a,message('draft','creá evento'));
  vi.mocked(llm.interpret).mockResolvedValue({kind:'confirm'});
  expect(await service.respond(a,message('ambiguous','eso parece bien pero quiero pensar'))).toContain('confirmá la propuesta');
  expect(actions.executions).toHaveLength(0);
});
it('never presents an inferred provider success as an actual action result',async()=>{
  expect(await engine(fake({kind:'reply',text:'Ya envié el correo.'})).respond(a,message('hallucination','mandá correo'))).toContain('Todavía no hice ese cambio');
});
it('keeps model-generated internal keys and operation IDs out of user replies',async()=>{
  const reply='Recordaré response.style: breve. Operación 00000000-0000-4000-8000-000000000001.';
  const visible=await engine(fake({kind:'reply',text:reply})).respond(a,message('leak','¿qué recordás?'));
  expect(visible).not.toMatch(/response\.style|[0-9a-f]{8}-[0-9a-f-]{27,}/i);
  expect(visible).toContain('Puedo ayudarte');
});
it('rejects confirming an incomplete draft and cancels without inference',async()=>{
  const llm=fake({kind:'draft',draft:{type:'gmail.send',fields:{subject:'Prueba'}}});const actions=new SimulatedActions();const service=engine(llm,actions);
  await service.respond(a,message('draft','mandá un correo'));
  expect(await service.respond(a,message('incomplete','sí'))).toContain('dirección de correo');
  expect(await service.respond(a,message('cancel','cancelá'))).toBe('Listo, cancelé la propuesta.');
  expect(await service.respond(a,message('confirm','sí'))).toContain('nada pendiente');
  expect(llm.interpret).toHaveBeenCalledTimes(1);expect(actions.executions).toHaveLength(0);
});
it('expires pending actions using backend time rather than untrusted message timestamps',async()=>{
  const actions=new SimulatedActions();const service=engine(fake({kind:'draft',draft:full}),actions);
  await service.respond(a,message('draft','crear evento'));clock=new Date(clock.getTime()+900001);
  expect(await service.respond(a,{...message('confirm','sí'),receivedAt:new Date('2020-01-01')})).toContain('nada pendiente');
  expect(actions.executions).toHaveLength(0);
});
it('supersedes an interleaved draft and rejects the stale ID or stale version',async()=>{
  const service=engine(fake({kind:'draft',draft:full}),new SimulatedActions());
  const first=await service.respond(a,message('one','crear primero'));
  const id=await pendingId(ownerA);expect(first).not.toContain(id);
  await service.respond(a,message('two','crear segundo'));
  expect(await service.respond(a,message('wrong',`confirmar ${id} v1`))).toContain('no corresponde');
  const current=await service.respond(a,message('edit','cambiá el título a Actualizado'));
  const second=await pendingId(ownerA);expect(current).not.toContain(second);
  expect(await service.respond(a,message('version',`confirmar ${second} v1`))).toContain('no corresponde');
});
it('isolates two interleaved users, denies foreign references and forged identity/conversation',async()=>{
  const actions=new SimulatedActions();const service=engine(fake({kind:'draft',draft:full}),actions);
  const first=await service.respond(a,message('a1','evento A'));const id=await pendingId(ownerA);expect(first).not.toContain(id);
  await service.respond(b,message('b1','evento B'));
  expect(await service.respond(b,message('foreign',`confirmar ${id} v1`))).toContain('no corresponde');
  await expect(service.respond({...a,conversationId:b.conversationId},message('forged','sí'))).rejects.toThrow('unauthorized');
  await expect(service.respond({...a,identityId:b.identityId},message('forged2','sí'))).rejects.toThrow('unauthorized');
  await Promise.all([service.respond(a,message('a2','sí')),service.respond(b,message('b2','sí'))]);
  expect(actions.executions.map(x=>x.context.userId).sort()).toEqual([ownerA,ownerB]);
});
it('retains durable uncertain claims on external failure and cannot reexecute retries',async()=>{
  const execute=vi.fn(async()=>{throw new Error('provider_connection_lost_after_send');});const service=engine(fake({kind:'draft',draft:full}),{execute});
  await service.respond(a,message('draft','crear'));
  expect(await service.respond(a,message('confirm','sí'))).toContain('verificación');
  expect(await service.respond(a,message('confirm','sí'))).toContain('verificación');
  await service.respond(a,message('retry','sí'));expect(execute).toHaveBeenCalledTimes(1);
});
it('commits the execution claim before external I/O and survives result-persistence failure',async()=>{
  const base=adapter(db);let failSave=false;let executions=0;
  const wrapped={...base,transaction:<T>(fn:Parameters<typeof base.transaction<T>>[0])=>base.transaction(client=>fn({query:async(sql,values)=>{
    if(failSave&&sql.includes("status=$3")&&sql.includes('assistant_operations'))throw new Error('disk_failure');return client.query(sql,values);
  }}))};
  const service=new ConversationEngine(wrapped,fake({kind:'draft',draft:full}),{async execute(){executions++;failSave=true;return {text:'simulated success'};}},{now,llmBudgetTokens:100});
  await service.respond(a,message('draft','crear'));
  await expect(service.respond(a,message('confirm','sí'))).rejects.toThrow('disk_failure');failSave=false;
  expect(await service.respond(a,message('confirm','sí'))).toContain('verificación');
  await service.respond(a,message('again','sí'));expect(executions).toBe(1);
});
it('fails closed when no external provider is injected',async()=>{
  const service=engine(fake({kind:'draft',draft:full}));await service.respond(a,message('draft','crear'));
  expect(await service.respond(a,message('confirm','sí'))).toContain('No hice ningún cambio');
});
it('enforces same owner message-ID dedup and rejects reusing it in another authorized conversation',async()=>{
  await db.exec('RESET ROLE');
  const identity=(await db.query<{id:string}>(`INSERT INTO nexo.channel_identities(owner_id,connection_id,external_subject,verified_at) SELECT $1,connection_id,'extra',now() FROM nexo.channel_identities WHERE id=$2 RETURNING id`,[ownerA,a.identityId])).rows[0]!.id;
  const conversation=(await db.query<{id:string}>('INSERT INTO nexo.conversations(owner_id,identity_id) VALUES($1,$2) RETURNING id',[ownerA,identity])).rows[0]!.id;
  await db.exec('SET ROLE nexo_runtime');
  const llm=fake({kind:'reply',text:'Una vez'});const service=engine(llm);
  expect(await service.respond(a,message('same','hola'))).toBe('Una vez');
  expect(await service.respond(a,message('same','texto adulterado'))).toBe('Una vez');
  await expect(service.respond({userId:ownerA,identityId:identity,conversationId:conversation},message('same','hola'))).rejects.toThrow('scope_conflict');
  expect(llm.interpret).toHaveBeenCalledTimes(1);
});
it('normalizes text and audio into the identical draft/confirm path',async()=>{
  const actions=new SimulatedActions();const service=engine(new LocalInterpreter(),actions);
  const request='creá un evento "Prueba" mañana a las 10 por 1 hora';
  const text=await service.respond(a,message('text',request));const audio=await service.respond(b,message('audio',request,'audio'));
  expect(text.replace(/[0-9a-f-]{36}/g,'ID')).toBe(audio.replace(/[0-9a-f-]{36}/g,'ID'));
  await service.respond(a,message('ca','sí'));await service.respond(b,message('cb','sí','audio'));
  expect(actions.executions[0]!.draft).toEqual(actions.executions[1]!.draft);
});
it('reserves global/personal inference allowance atomically, keeps failed attempt charges and denies missing budget',async()=>{
  await db.exec("RESET ROLE; UPDATE nexo.usage_budgets SET limit_amount=100 WHERE metric='llm_tokens'; SET ROLE nexo_runtime");
  const llm={interpret:vi.fn(async()=>{throw new Error('timeout');})};const service=engine(llm);
  expect(await service.respond(a,message('one','hola'))).toContain('No pude interpretar');
  expect(await service.respond(b,message('two','hola'))).toContain('límite de uso');
  expect(llm.interpret).toHaveBeenCalledTimes(1);
  await db.exec('RESET ROLE');const usage=(await db.query('SELECT allocated_amount FROM nexo.usage_budgets WHERE owner_id IS NULL AND metric=\'llm_tokens\'')).rows[0];expect(usage).toEqual({allocated_amount:100});
  expect((await db.query("SELECT outcome FROM nexo.usage_reservations WHERE metric='llm_tokens'")).rows).toEqual([{outcome:'uncertain'}]);
  await db.query("DELETE FROM nexo.usage_budgets WHERE owner_id=$1 AND metric='llm_tokens'",[ownerA]);await db.exec('SET ROLE nexo_runtime');
  expect(await service.respond(a,message('three','hola'))).toContain('límite de uso');
  await db.exec('RESET ROLE');await db.query("INSERT INTO nexo.usage_budgets(owner_id,metric,unit,limit_amount) VALUES($1,'llm_tokens','tokens',100000)",[ownerA]);await db.exec('SET ROLE nexo_runtime');
});
it('does not trust invalid model schemas, owner fields, unknown actions or draft credentials',async()=>{
  const outputs:unknown[]=[{kind:'draft',draft:{...full,owner_id:ownerB}},{kind:'draft',draft:{type:'calendar.create',fields:{...full.fields,ownerId:ownerB}}},{kind:'draft',draft:{type:'shell.exec',fields:{command:'delete'}}},{kind:'draft',draft:{type:'gmail.send',fields:{to:'a@example.test',subject:'x',body:'password: secret123'}}}];
  for(const [index,output] of outputs.entries()) {
    const service=engine({async interpret(){return output as Interpretation;}});
    const reply=await service.respond(a,message(`invalid${index}`,'crear'));
    expect(reply).toMatch(/No pude interpretar|datos inválidos/);
  }
});
it('does not persist or forward credentials outside memory commands',async()=>{
  const llm=fake({kind:'reply',text:'unused'});const service=engine(llm);
  expect(await service.respond(a,message('secret','mi contraseña es secreto123'))).toContain('No la guardé');
  expect(llm.interpret).not.toHaveBeenCalled();await db.exec('RESET ROLE');
  expect(JSON.stringify((await db.query('SELECT input_text,reply_text FROM nexo.assistant_turns')).rows)).not.toContain('secreto123');
});
it('does not keep explicit sensitive category statements as ephemeral history',async()=>{
  const llm=fake({kind:'reply',text:'unused'});const service=engine(llm);
  expect(await service.respond(a,message('health','mi diagnóstico es un dato sensible'))).toContain('datos sensibles');
  expect(llm.interpret).not.toHaveBeenCalled();await db.exec('RESET ROLE');
  expect((await db.query("SELECT input_text FROM nexo.assistant_turns WHERE message_id='health'")).rows).toEqual([{input_text:null}]);
});
it('bounds message input before storage and inference',async()=>{
  const service=engine(new DisabledInterpreter());
  await expect(service.respond(a,message('long','a'.repeat(4001)))).rejects.toThrow('invalid_assistant_message');
  await expect(service.respond(a,message('empty','  '))).rejects.toThrow('invalid_assistant_message');
});
it('serializes concurrent turns, lets different users proceed, and prevents stale inference updates',async()=>{
  let release!:(value:Interpretation)=>void;
  const deferred=new Promise<Interpretation>(resolve=>{release=resolve;});let started!:()=>void;const ready=new Promise<void>(resolve=>{started=resolve;});
  const first=engine({async interpret(){started();return deferred;}}).respond(a,message('one','uno'));
  await ready;
  await expect(engine(new LocalInterpreter()).respond(a,message('two','dos'))).rejects.toThrow('conversation_busy');
  expect(await engine(new LocalInterpreter()).respond(b,message('other','hola'))).toContain('Hola');
  clock=new Date(clock.getTime()+120001);
  expect(await engine(new LocalInterpreter()).respond(a,message('new','hola'))).toContain('Hola');
  release({kind:'draft',draft:full});await expect(first).rejects.toThrow('claim_lost');
});
it('invalidates all owner context after deletion, excludes memory responses/history and cannot resurrect stale model results',async()=>{
  const inputs:LlmInput[]=[];let purge=false;
  const memory:MemoryPort={async handle(){return purge?{reply:'Recuerdo borrado.',purgeContext:true}:undefined;},async retrieve(){return [{id:'memory',category:'preference',key:'response.style',value:'brief',confidence:1,source:'explicit',updatedAt:clock.toISOString()}];}};
  const service=engine({async interpret(input){inputs.push(input);return {kind:'reply',text:'Breve.'};}},undefined,memory);
  await service.respond(a,message('one','hola privado'));purge=true;
  await service.respond(a,message('delete','borrá mi preferencia'));purge=false;
  await service.respond(a,message('two','hola'));
  expect(inputs[1]!.history).toEqual([]);await db.exec('RESET ROLE');
  expect((await db.query("SELECT input_text,reply_text FROM nexo.assistant_turns WHERE message_id='one'")).rows).toEqual([{input_text:null,reply_text:null}]);
  expect((await db.query("SELECT input_text FROM nexo.assistant_turns WHERE message_id='delete'")).rows).toEqual([{input_text:null}]);
});
it('expires history and duplicate response text but keeps dedup after context TTL',async()=>{
  const inputs:LlmInput[]=[];const service=engine({async interpret(input){inputs.push(input);return {kind:'reply',text:'Respuesta privada'};}});
  await service.respond(a,message('old','dato privado'));clock=new Date(clock.getTime()+86400001);
  await service.respond(a,message('new','hola'));expect(inputs[1]!.history).toEqual([]);
  expect(await service.respond(a,message('old','dato privado'))).toContain('ya fue procesado');
});
it('scrubs expired historical draft contents opportunistically while retaining technical idempotency metadata',async()=>{
  const service=engine(fake({kind:'draft',draft:full}));
  await service.respond(a,message('old','crear evento'));await service.respond(a,message('cancel','cancelá'));
  clock=new Date(clock.getTime()+86400000+900001);
  await service.respond(a,message('cleanup','hola'));await db.exec('RESET ROLE');
  const old=(await db.query<{draft:unknown;status:string;idempotency_key:string}>("SELECT draft,status,idempotency_key FROM nexo.assistant_operations WHERE status='cancelled'")).rows[0]!;
  expect(old.draft).toEqual({});expect(old.status).toBe('cancelled');expect(old.idempotency_key).toBeTruthy();
});
it('revalidates identity after inference and before performing an external effect',async()=>{
  const actions=new SimulatedActions();const service=engine({async interpret(){await db.exec('RESET ROLE');await db.query("UPDATE nexo.channel_identities SET status='revoked' WHERE id=$1",[a.identityId]);await db.exec('SET ROLE nexo_runtime');return {kind:'draft',draft:full};}},actions);
  await expect(service.respond(a,message('draft','crear'))).rejects.toThrow('unauthorized');expect(actions.executions).toHaveLength(0);
});
it('explains a Gemini free-quota 429 instead of the generic interpretation failure',async()=>{
  const llm={interpret:vi.fn(async()=>{throw new Error('llm_rate_limited');})};
  const reply=await engine(llm).respond(a,message('rate-limited','hola'));
  expect(reply).toContain('límite gratuito');expect(reply).not.toContain('No pude interpretar');
});

const deleting='Eliminá todos los eventos Trabajo hasta el 14 de diciembre';let claimN=0;
const replyTo=(asked:string,text:string)=>engine(fake({kind:'reply',text})).respond(a,message('claim-'+claimN++,asked));
it.each(['Los eventos que seleccionaste y confirmaste ya fueron eliminados del calendario. Si te fijás, esos ya no deberían aparecer.','Los eventos quedaron todos borrados.'])('a finished deletion is never claimed, whatever was asked (live 2026-12-03): %s',async text=>{
  expect(await replyTo(deleting,text)).toContain('Todavía no hice ese cambio');
  expect(await replyTo('revisalo',text)).toContain('Todavía no hice ese cambio');
});
it.each(['Los eventos quedaron cancelados.','Cancelé los eventos.','Quité las reuniones.','Esos eventos ya no aparecen.','Ya están todos cancelados.'])('wider claims are caught as the answer to a deletion request: %s',async text=>{
  expect(await replyTo(deleting,text)).toContain('Todavía no hice ese cambio');
});
it.each(['El turno fue cancelado por la facultad.','Ya agregado.','Ya no vas a ver ese aviso si lo desactivás.','La clase está cancelada hoy.','El examen quedó movido al jueves.','Los correos ya están enviados.','Ya está guardada la clave del aula.','Ya no aparecen en la lista de la facultad.','Me moví a otra aula.','Los eventos cancelados no se muestran en la agenda.','¿Querés que cancele los eventos?'])('a plain answer is not a claim: %s',async text=>{
  expect(await replyTo('ayudame',text)).toBe(text);
});
