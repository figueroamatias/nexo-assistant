// Local disposable PostgreSQL only. No dotenv, existing connections or live providers.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync,readFileSync,readdirSync,writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:net';
import pg from 'pg';
import { asUser,assertRuntimeRole,transactional } from '../src/providers/database.js';
import { ConversationEngine,purgeConversationContext } from '../src/assistant/conversation.js';
import { HybridMemory,MemoryService } from '../src/assistant/memory.js';
import { LocalInterpreter,SimulatedActions } from '../src/assistant/simulator.js';
import { GeminiInterpreter } from '../src/assistant/gemini.js';
import type { AssistantContext,Interpretation,LlmInput,LlmPort,NormalizedMessage } from '../src/assistant/contracts.js';

globalThis.fetch=async()=>{throw new Error('demo_external_network_disabled');};
const transcript:string[]=['# Demo local de etapas 3–4','',
  'PostgreSQL nativo descartable; Gemini y Calendar simulados. NO crea eventos reales. No lee .env ni modifica presupuestos existentes.',
  'El Gemini simulado es una fixture explícita: verifica contexto e interpreta un vocabulario limitado. Esta demo no acredita la calidad del Gemini real.',''];
const out=(line:string)=>{transcript.push(line);console.log(line);};
const clean=(line:string)=>line.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi,'<operación>');
class DemoGemini implements LlmPort {
  readonly inputs:LlmInput[]=[];
  private local=new LocalInterpreter();
  async interpret(input:LlmInput):Promise<Interpretation> {
    this.inputs.push(structuredClone(input));
    if(input.text==='Hola, quiero que me ayudes a organizar la semana')return {kind:'reply',text:'Claro. Podemos empezar por tus compromisos y después ordenar las prioridades. ¿Qué necesitás resolver primero?'};
    if(input.text==='Empecemos por eso que dijiste primero') {
      assert.ok(input.history.some(turn=>turn.text.includes('compromisos')));
      return {kind:'reply',text:'Empecemos por tus compromisos de la semana. Contame cuáles tienen fecha fija.'};
    }
    return this.local.interpret(input);
  }
}

const bin=process.env.NEXO_TEST_PG_BIN??(process.platform==='win32'?'C:/Program Files/PostgreSQL/18/bin':'/usr/lib/postgresql/18/bin');
const temp=mkdtempSync(join(tmpdir(),'nexo-stage34-demo-')),data=join(temp,'data');
const run=(name:string,args:string[])=>execFileSync(join(bin,name+(process.platform==='win32'?'.exe':'')),args,{windowsHide:true,stdio:'ignore',timeout:30000});
const probe=createServer();await new Promise<void>(resolve=>probe.listen(0,'127.0.0.1',resolve));
const port=(probe.address() as {port:number}).port;await new Promise<void>(resolve=>probe.close(()=>resolve()));
const pool=(database:string,user:string)=>new pg.Pool({host:'127.0.0.1',port,user,database,max:4,statement_timeout:5000,connectionTimeoutMillis:5000});
const bootstrap=pool('postgres','postgres'),admin=pool('nexo_stage34_demo','postgres');
const migrator=pool('nexo_stage34_demo','nexo_demo_migrator'),runtime=pool('nexo_stage34_demo','nexo_demo_runtime');
let started=false;
try {
  run('initdb',['-D',data,'-U','postgres','--auth=trust','--encoding=UTF8','--no-locale']);
  run('pg_ctl',['-D',data,'-l',join(temp,'postgres.log'),'-o',`-p ${port} -h 127.0.0.1`,'-w','start']);started=true;
  await bootstrap.query('CREATE ROLE nexo_demo_migrator LOGIN CREATEROLE NOSUPERUSER NOBYPASSRLS');
  await bootstrap.query('CREATE DATABASE nexo_stage34_demo OWNER nexo_demo_migrator');
  for(const file of readdirSync(new URL('../supabase/migrations/',import.meta.url)).filter(file=>file.endsWith('.sql')).sort())
    await migrator.query(readFileSync(new URL(`../supabase/migrations/${file}`,import.meta.url),'utf8'));
  await admin.query('CREATE ROLE nexo_demo_runtime LOGIN NOSUPERUSER NOBYPASSRLS IN ROLE nexo_runtime');
  const db=transactional(runtime);await assertRuntimeRole(db);
  out(`PostgreSQL ${(await admin.query('SHOW server_version')).rows[0].server_version as string}. Diez migraciones aplicadas; rol runtime restringido.`);
  const a='00000000-0000-4000-8000-000000004301',b='00000000-0000-4000-8000-000000004302';
  await admin.query("INSERT INTO nexo.users(id,display_name) VALUES($1,'Usuario A sintético'),($2,'Usuario B sintético')",[a,b]);
  await admin.query("INSERT INTO nexo.assistant_settings(owner_id,timezone) VALUES($1,'America/Argentina/Cordoba'),($2,'America/Argentina/Cordoba')",[a,b]);
  const connection=(await admin.query("INSERT INTO nexo.channel_connections(channel,external_account_id,external_endpoint_id,status) VALUES('local','demo-only','demo-only','active') RETURNING id")).rows[0].id as string;
  const contexts:AssistantContext[]=[];
  for(const [owner,subject] of [[a,'demo-a'],[a,'demo-a-later'],[b,'demo-b']]) {
    const i=(await admin.query('INSERT INTO nexo.channel_identities(owner_id,connection_id,external_subject,verified_at) VALUES($1,$2,$3,now()) RETURNING id',[owner,connection,subject])).rows[0].id as string;
    const c=(await admin.query('INSERT INTO nexo.conversations(owner_id,identity_id) VALUES($1,$2) RETURNING id',[owner,i])).rows[0].id as string;
    contexts.push({userId:owner!,identityId:i,conversationId:c});
  }
  // Fictional accounting exists solely in this new disposable cluster, never in an existing DB.
  await admin.query("INSERT INTO nexo.usage_budgets(owner_id,metric,unit,limit_amount) VALUES(NULL,'llm_tokens','tokens',1000000),($1,'llm_tokens','tokens',600000),($2,'llm_tokens','tokens',300000)",[a,b]);
  const [ca,later,cb]=contexts as [AssistantContext,AssistantContext,AssistantContext];
  let clock=Date.parse('2026-10-29T15:00:00Z'),sequence=0;
  const now=()=>new Date(clock),llm=new DemoGemini(),actions=new SimulatedActions(),memory=new HybridMemory({now});
  const engine=new ConversationEngine(db,llm,actions,{memory,now}),memories=new MemoryService(db,memory,purgeConversationContext);
  const say=async(ctx:AssistantContext,text:string,id?:string)=>{
    clock+=1000;
    const message:NormalizedMessage={id:id??`demo-${++sequence}`,text,kind:'text',receivedAt:now()};
    const response=await engine.respond(ctx,message);
    out(`\n**${ctx.userId===a?'Usuario A':'Usuario B'}${ctx===later?' · conversación nueva':''}:** ${text}\n\n**Nexo:** ${clean(response)}`);
    return response;
  };
  out('\n## Caso A — conversación y referencia');
  await say(ca,'Hola, quiero que me ayudes a organizar la semana');
  assert.match(await say(ca,'Empecemos por eso que dijiste primero'),/compromisos/);
  out('PASS A: la fixture recibió y comprobó el turno anterior.');
  out('\n## Caso B — preferencia entre conversaciones');
  const originalTime=now();
  await say(ca,'¿Qué sabés de mí?');
  await say(ca,'Recordá que prefiero respuestas cortas','remember-short');
  await say(ca,'¿Qué preferencias tenés guardadas?');
  assert.equal(await say(later,'hola'),'Hola. ¿En qué te ayudo?');
  const selected=llm.inputs.at(-1)!;
  assert.equal(selected.history.length,0);assert.equal(selected.memories.length,1);
  out(`PASS B: historial anterior enviado = 0 entradas; recuerdos seleccionados = 1 (${Buffer.byteLength(JSON.stringify(selected.memories))} bytes).`);
  out('\n## Caso C — corrección, borrado y reentrega antigua');
  await say(later,'Ahora prefiero respuestas detalladas');
  assert.match(await say(ca,'hola'),/soy Nexo/);
  await say(ca,'Borrá esa preferencia');
  assert.deepEqual(await memories.retrieve(later,'hola'),[]);
  await memories.handle(ca,{id:'old-context-replay',text:'Recordá que prefiero respuestas cortas',kind:'text',receivedAt:originalTime});
  assert.deepEqual(await memories.retrieve(later,'hola'),[]);
  await say(later,'¿Qué recordás ahora?');
  await say(later,'hola');assert.equal(llm.inputs.at(-1)!.history.length,0);assert.equal(llm.inputs.at(-1)!.memories.length,0);
  out('PASS C: sin recuerdo, sin historial derivado y reentrega antigua bloqueada. El borrado no elimina eventos de transporte ni backups.');
  out('\n## Caso D — borrador y confirmaciones');
  await say(ca,'Agendame una reunión mañana a las 10');
  await say(ca,'título: Planificación semanal');
  assert.match(await say(ca,'por 1 hora'),/confirmás/i);
  assert.equal(actions.executions.length,0);
  await say(ca,'Cambiá la hora a las 11');assert.equal(actions.executions.length,0);
  const confirmation:NormalizedMessage={id:'confirm-same-id',text:'sí',kind:'text',receivedAt:now()};
  const confirmed=await Promise.all([engine.respond(ca,confirmation),engine.respond(ca,confirmation)]);
  out(`\n**Usuario A:** sí (misma confirmación recibida dos veces concurrentemente)\n\n**Nexo:** ${clean(confirmed[0]!)}`);
  await say(ca,'sí');
  assert.equal(actions.executions.length,1);assert.match(actions.executions[0]!.draft.fields.start!,/T14:00:00/);
  out('PASS D: dos confirmaciones concurrentes + otra repetida; exactamente 1 ejecución simulada a las 11:00 de Córdoba. CERO eventos reales de Google Calendar.');
  out('\n## Caso E — dos usuarios concurrentes');
  await Promise.all([say(ca,'Recordá que prefiero respuestas cortas'),say(cb,'Recordá que prefiero respuestas detalladas')]);
  await Promise.all([say(ca,'hola'),say(cb,'hola')]);
  await Promise.all([say(ca,'creá un evento "A privado" mañana a las 10 por 1 hora'),say(cb,'creá un evento "B privado" mañana a las 11 por 1 hora')]);
  await assert.rejects(memories.retrieve({...ca,conversationId:cb.conversationId},'hola'));
  await assert.rejects(engine.respond({...ca,conversationId:cb.conversationId},{id:'cross-user',text:'sí',kind:'text',receivedAt:now()}));
  await asUser(db,a,async client=>{
    for(const table of ['assistant_memories','assistant_operations','assistant_turns'])
      assert.equal((await client.query(`SELECT * FROM nexo.${table} WHERE owner_id=$1`,[b])).rows.length,0);
    await assert.rejects(client.query('UPDATE nexo.usage_budgets SET limit_amount=9999999 WHERE owner_id=$1',[a]));
  });
  assert.deepEqual((await memories.retrieve(ca,'hola')).map(record=>record.value),['breve']);
  assert.deepEqual((await memories.retrieve(cb,'hola')).map(record=>record.value),['detallado']);
  assert.equal((await admin.query("SELECT count(*)::int AS n FROM nexo.assistant_operations WHERE status='pending'")).rows[0].n,2);
  out('PASS E: memorias diferentes, dos borradores pendientes separados, contexto propio, cruces denegados y runtime sin permiso para aumentar presupuesto.');
  let requestBytes=0,requestCharacters=0;
  const fakeFetch:typeof fetch=async(_url,options)=>{
    const body=String(options?.body);requestBytes=Buffer.byteLength(body);requestCharacters=body.length;
    return new Response(JSON.stringify({candidates:[{finishReason:'STOP',content:{parts:[{text:JSON.stringify({kind:'reply',text:'Hola.'})}]}}]}));
  };
  await new GeminiInterpreter({apiKey:'synthetic-demo-key',model:'gemini-simulated',maxOutputTokens:128,fetch:fakeFetch}).interpret({text:'Hola. Respondé con un saludo breve.',now:now().toISOString(),timezone:'America/Argentina/Cordoba',history:[],memories:[]});
  out(`\n## Preparación de una prueba futura\nPetición capturada con HTTP simulado: ${requestBytes} bytes UTF-8 / ${requestCharacters} caracteres, incluidos sistema y esquema. Aproximación orientativa a 4 caracteres/token: ${Math.ceil(requestCharacters/4)} tokens de entrada; salida limitada a 128. Reserva interna por defecto: 32768, distinta del consumo real. No se consultó countTokens ni se hizo ninguna llamada real.`);
  out('\n**RESULTADO: A–E PASS. Gemini real = 0 llamadas. Google Calendar real = 0 operaciones.**');
  if(process.argv.includes('--write-transcript'))writeFileSync(new URL('../docs/stage34-demo-transcript.md',import.meta.url),transcript.join('\n')+'\n');
} finally {
  await Promise.all([runtime.end(),migrator.end(),admin.end(),bootstrap.end()]);
  if(started)run('pg_ctl',['-D',data,'-m','fast','-w','stop']);
  // Keep synthetic temp data/logs for diagnostics; never recursively remove a computed path.
}
