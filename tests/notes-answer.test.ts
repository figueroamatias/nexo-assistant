import { createHash } from 'node:crypto';
import { afterAll,beforeAll,expect,it } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { adapter,migrate,seed,ownerA } from './helpers/database.js';
import { asUser } from '../src/providers/database.js';
import { GitHubHttp } from '../src/notes/github.js';
import { NotesService } from '../src/notes/service.js';
import { ConversationEngine,clipAnswer } from '../src/assistant/conversation.js';
import { GeminiNotesAnswerer } from '../src/assistant/gemini.js';
import type { AssistantContext,Interpretation,LlmPort,NotesAnswerPort } from '../src/assistant/contracts.js';

// Synthetic vault shaped like «Europa/». No real data.
const sha1=(s:string)=>createHash('sha1').update(s).digest('hex');
let files:Map<string,string>;
const json=(body:unknown,status=200)=>new Response(JSON.stringify(body),{status,headers:{'content-type':'application/json'}});
const fetcher:typeof fetch=async(input)=>{
  const path=decodeURIComponent(new URL(String(input)).pathname);const repo='/repos/user/vault';
  if(path===repo)return json({full_name:'user/vault',private:true,permissions:{push:true}});
  const rest=path.slice(repo.length);
  if(rest==='/branches/main')return json({commit:{sha:sha1('head')}});
  if(rest.startsWith('/git/trees/')) {
    const dirs=new Set([...files.keys()].flatMap(p=>p.split('/').slice(0,-1).map((_,i,a)=>a.slice(0,i+1).join('/'))));
    return json({truncated:false,tree:[...[...dirs].map(p=>({path:p,type:'tree',sha:sha1(p)})),...[...files].map(([p,t])=>({path:p,type:'blob',sha:sha1(t),size:t.length}))]});
  }
  if(rest.startsWith('/git/blobs/')) {
    const text=[...files.values()].find(t=>sha1(t)===rest.slice('/git/blobs/'.length));
    return text===undefined?json({},404):json({content:Buffer.from(text).toString('base64'),encoding:'base64'});
  }
  return json({},404);
};
type Input=Parameters<NotesAnswerPort['answer']>[0];
let db:PGlite;let notes:NotesService;let ctx:AssistantContext;let seq=0;
let next:Interpretation;let seen:Input[];let reply:string|Error;
const answerer:NotesAnswerPort={answer:async input=>{seen.push(input);if(reply instanceof Error)throw reply;return reply;}};
const ask=(text:string)=>new ConversationEngine(adapter(db),{interpret:async()=>next} as LlmPort,undefined,{notes,notesAnswer:answerer,llmBudgetTokens:100})
  .respond(ctx,{id:`n-${seq++}`,text,kind:'text',receivedAt:new Date()});
const search=(q:string)=>{next={kind:'query',query:{type:'notes.search',fields:{q}}};};
const bigMain='---\ntipo: viaje\n---\n# Viaje\n'+'Relleno del viaje. '.repeat(60)+'\n\n| Ciudad | Fechas |\n|---|---|\n| Lisboa | 27/12 al 30/12 |\n| Madrid | 30/12 al 02/01 |\n| Roma | 02/01 al 05/01 |\n';
beforeAll(async()=>{
  db=new PGlite();await migrate(db);await seed(db);
  await db.exec(`INSERT INTO nexo.usage_budgets(owner_id,metric,unit,limit_amount) SELECT owner_id,'llm_tokens','tokens',100000 FROM (VALUES(NULL::uuid),('${ownerA}'::uuid)) owners(owner_id)`);
  const row=(await db.query<{id:string;identity_id:string}>('INSERT INTO nexo.conversations(owner_id,identity_id) SELECT owner_id,id FROM nexo.channel_identities WHERE owner_id=$1 RETURNING id,identity_id',[ownerA])).rows[0]!;
  ctx={userId:ownerA,conversationId:row.id,identityId:row.identity_id};
  files=new Map([
    ['Europa/00 Viaje.md',bigMain],
    ['Europa/Pasajes/Vuelo ida.md','# Vuelo ida\nVuelo TAP Buenos Aires a Lisboa.\n'],
    ['Europa/Pasajes/Vuelo vuelta.md','# Vuelo vuelta\nVuelo Roma a Buenos Aires.\n'],
    ['Europa/Pasajes/Vuelo interno.md','# Vuelo interno\nVuelo Madrid a Roma.\n'],
  ]);
  notes=new NotesService(adapter(db),{encryptionKey:Buffer.alloc(32,7).toString('base64')},new GitHubHttp(fetcher,async()=>{}));
  await notes.connect(ownerA,{repo:'user/vault',branch:'main',root:'',token:'github_pat_fake_token_for_tests_only'});
});
afterAll(async()=>{await db.close();});

it('(a) the answer step gets the whole main note, table included, not an 800 character clip',async()=>{
  seen=[];reply='Lisboa, Madrid y Roma.';search('ciudades viaje');
  expect(await ask('mostrame todas las ciudades del viaje')).toBe('Lisboa, Madrid y Roma.');
  const main=seen[0]!.notes[0]!;
  expect(main.path).toBe('Europa/00 Viaje');expect(main.truncated).toBe(false);
  expect(main.text).toBe(bigMain);expect(main.text.length).toBeGreaterThan(800);expect(main.text).toContain('| Roma | 02/01 al 05/01 |');
  expect(seen[0]!.omitted).toBe(0);
});
it('(b) «vuelos separados por •»: every flight note reaches Gemini and the instruction gives format priority',async()=>{
  seen=[];reply='Ida • Vuelta • Interno';search('vuelos viaje');
  let body='';
  const real=new GeminiNotesAnswerer({apiKey:'k',model:'gemini-test',fetch:async(_u,init)=>{
    body=String(init!.body);
    return json({candidates:[{finishReason:'STOP',content:{parts:[{text:'Ida • Vuelta • Interno'}]}}]});
  }});
  const engine=new ConversationEngine(adapter(db),{interpret:async()=>next} as LlmPort,undefined,{notes,notesAnswer:real,llmBudgetTokens:100});
  search('vuelos');
  expect(await engine.respond(ctx,{id:`n-${seq++}`,text:'decime los vuelos del viaje separados por •',kind:'text',receivedAt:new Date()})).toBe('Ida • Vuelta • Interno');
  const sent=JSON.parse(body);const data=JSON.parse(sent.contents[0].parts[0].text);
  expect(data.notes.map((n:{path:string})=>n.path).sort()).toEqual(['Europa/Pasajes/Vuelo ida','Europa/Pasajes/Vuelo interno','Europa/Pasajes/Vuelo vuelta']);
  expect(data.question).toContain('separados por •');
  expect(sent.systemInstruction.parts[0].text).toMatch(/pedido de formato|ese pedido manda/);
  expect(sent.systemInstruction.parts[0].text).toContain('prioridad sobre las preferencias de estilo');
  expect(sent.systemInstruction.parts[0].text).not.toContain('máximo 4 oraciones');
  expect(sent.generationConfig.maxOutputTokens).toBe(2048);
});
it('(c) 25 matching notes: 20 are sent, omitted is 5 and the fallback list says so',async()=>{
  for(let i=0;i<25;i++)files.set(`Masa/Nota ${String(i).padStart(2,'0')}.md`,`tema comun ${i}\n`);
  seen=[];reply='ok';search('tema comun');
  await ask('todas las de tema comun');
  expect(seen[0]!.notes).toHaveLength(20);expect(seen[0]!.omitted).toBe(5);expect(seen[0]!.partial).toBe(true);
  seen=[];reply=new Error('llm_rate_limited');search('tema comun');
  expect(await ask('todas las de tema comun otra vez')).toContain('…y 5 más');
  for(const key of [...files.keys()].filter(k=>k.startsWith('Masa/')))files.delete(key);
});
it('long notes are windowed (6000 chars, marked) and the 48 KB budget names what did not fit',async()=>{
  for(let i=0;i<12;i++)files.set(`Largas/N${String(i).padStart(2,'0')}.md`,`inicio\n${'palabra '.repeat(1000)}clave${i} tema largo\n${'cola '.repeat(2000)}`);
  seen=[];reply='ok';search('tema largo');
  await ask('todas las notas largas');
  const sent=seen[0]!;
  expect(sent.notes.every(n=>n.truncated&&n.text.endsWith('(recortada)')&&n.text.length<=6200)).toBe(true);
  expect(sent.notes.some(n=>n.text.includes('tema largo'))).toBe(true);
  const bytes=sent.notes.reduce((t,n)=>t+Buffer.byteLength(JSON.stringify(n.text)),0);
  expect(bytes).toBeLessThanOrEqual(48*1024);
  expect(sent.notes.length+(sent.omittedPaths?.length??0)).toBe(12);
  expect(sent.omitted).toBe(sent.omittedPaths!.length);expect(sent.omitted).toBeGreaterThan(0);
  for(const key of [...files.keys()].filter(k=>k.startsWith('Largas/')))files.delete(key);
});
it('(d) an answer of 5000 characters is cut at the last whole line with the notice',async()=>{
  const long=Array.from({length:250},(_,i)=>`- Item numero ${String(i).padStart(3,'0')} con texto`).join('\n');
  expect(long.length).toBeGreaterThan(5000);
  seen=[];reply=long;search('vuelos');
  const out=await ask('todos los items');
  expect(out.length).toBeLessThanOrEqual(3800);
  expect(out.endsWith('(Sigue: pedime la parte que falta, por ejemplo «solo los de enero»)')).toBe(true);
  const body=out.split('\n').slice(0,-1);
  expect(body.every(l=>/^- Item numero \d{3} con texto$/.test(l))).toBe(true);
  expect(clipAnswer('corto')).toBe('corto');
});
it('history keeps only paths, never note text or the model answer; action verbs still fall back to the list',async()=>{
  seen=[];reply='Dato secreto de la nota: TOKEN-XYZ';search('vuelos');
  await ask('los vuelos');
  const stored=(await asUser(adapter(db),ownerA,c=>c.query('SELECT reply_text FROM nexo.assistant_turns WHERE owner_id=$1 ORDER BY sequence DESC LIMIT 1',[ownerA]))).rows[0];
  expect(String(stored?.reply_text)).toMatch(/^\[Búsqueda en notas «vuelos»: .*Vuelo ida/);
  expect(String(stored?.reply_text)).not.toContain('TOKEN-XYZ');expect(String(stored?.reply_text)).not.toContain('TAP');
  reply='Listo, creé la nota con los vuelos.';search('vuelos');
  expect(await ask('los vuelos de nuevo')).toContain('Encontré:');
});
