import { createHash } from 'node:crypto';
import { afterAll,beforeAll,beforeEach,expect,it } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { adapter,migrate,seed,ownerA } from './helpers/database.js';
import { asUser } from '../src/providers/database.js';
import { GitHubHttp } from '../src/notes/github.js';
import { NotesService } from '../src/notes/service.js';
import { ConversationEngine } from '../src/assistant/conversation.js';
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
let next:Interpretation;let seen:Input[];let interpretCalls:number;
let reply='Respuesta simulada';
const answerer:NotesAnswerPort={answer:async input=>{seen.push(input);return reply;}};
const ask=(text:string)=>new ConversationEngine(adapter(db),{interpret:async()=>{interpretCalls++;return next;}} as LlmPort,undefined,{notes,notesAnswer:answerer,llmBudgetTokens:100})
  .respond(ctx,{id:`f-${seq++}`,text,kind:'text',receivedAt:new Date()});
const search=(q:string,previa?:string)=>{next={kind:'query',query:{type:'notes.search',fields:{...(q?{q}:{}),...(previa?{previa}:{})}}};};
const lastStored=async()=>String((await asUser(adapter(db),ownerA,c=>c.query('SELECT reply_text FROM nexo.assistant_turns WHERE owner_id=$1 ORDER BY sequence DESC LIMIT 1',[ownerA]))).rows[0]?.reply_text);
const allStored=async()=>(await asUser(adapter(db),ownerA,c=>c.query('SELECT input_text,reply_text FROM nexo.assistant_turns WHERE owner_id=$1',[ownerA]))).rows;
beforeAll(async()=>{
  db=new PGlite();await migrate(db);await seed(db);
  await db.exec(`INSERT INTO nexo.usage_budgets(owner_id,metric,unit,limit_amount) SELECT owner_id,'llm_tokens','tokens',100000 FROM (VALUES(NULL::uuid),('${ownerA}'::uuid)) owners(owner_id)`);
  const row=(await db.query<{id:string;identity_id:string}>('INSERT INTO nexo.conversations(owner_id,identity_id) SELECT owner_id,id FROM nexo.channel_identities WHERE owner_id=$1 RETURNING id,identity_id',[ownerA])).rows[0]!;
  ctx={userId:ownerA,conversationId:row.id,identityId:row.identity_id};
  files=new Map([
    ['Europa/Pasajes/Vuelo ida.md','# Vuelo ida\nSECRETO-IDA vuelo a Lisboa.\n'],
    ['Europa/Pasajes/Vuelo vuelta.md','# Vuelo vuelta\nSECRETO-VUELTA vuelo a Buenos Aires.\n'],
    ['Europa/Pasajes/Pasaje tren.md','# Tren\nPasajes de tren.\n'],
  ]);
  notes=new NotesService(adapter(db),{encryptionKey:Buffer.alloc(32,7).toString('base64')},new GitHubHttp(fetcher,async()=>{}));
  await notes.connect(ownerA,{repo:'user/vault',branch:'main',root:'',token:'github_pat_fake_token_for_tests_only'});
});
afterAll(async()=>{await db.close();});
beforeEach(()=>{seen=[];interpretCalls=0;});

it('a format complaint redoes the answer on the same notes with the original question plus the correction',async()=>{
  search('vuelo ida');await ask('pasame los vuelos de ida');
  expect(seen[0]!.notes.map(n=>n.path)).toEqual(['Europa/Pasajes/Vuelo ida']);
  search('vuelo ida','si');await ask('no separaste con •');
  expect(seen).toHaveLength(2);
  expect(seen[1]!.notes.map(n=>n.path)).toEqual(['Europa/Pasajes/Vuelo ida']);
  expect(seen[1]!.notes[0]!.text).toContain('SECRETO-IDA');
  expect(seen[1]!.question).toBe('pasame los vuelos de ida\nCorrección del usuario: no separaste con •');
  expect(await lastStored()).toBe('[Búsqueda en notas (seguimiento) «vuelo ida»: Europa/Pasajes/Vuelo ida]');
});
it('chained corrections keep the original question and every earlier correction',async()=>{
  search('vuelo ida');await ask('vuelos de ida');
  search('vuelo ida','si');await ask('no separaste con •');
  search('vuelo','si');seen=[];await ask('faltan los de vuelta');
  expect(seen[0]!.question).toBe('vuelos de ida\nCorrección del usuario: no separaste con •\nCorrección del usuario: faltan los de vuelta');
  expect(seen[0]!.notes.map(n=>n.path).sort()).toEqual(['Europa/Pasajes/Vuelo ida','Europa/Pasajes/Vuelo vuelta']);
  search('vuelo','si');seen=[];await ask('ponelo en una tabla');
  expect(seen[0]!.question.startsWith('vuelos de ida\n')).toBe(true);
  expect(seen[0]!.question.endsWith('Corrección del usuario: ponelo en una tabla')).toBe(true);
});
it('one interpreter call and one answer per message',async()=>{
  search('vuelo ida','si');interpretCalls=0;seen=[];
  await ask('ponelo en una lista');
  expect(interpretCalls).toBe(1);expect(seen).toHaveLength(1);
});
it('widening the search adds the new notes without losing the previous ones',async()=>{
  search('vuelo ida');await ask('los vuelos de ida');
  search('vuelo','si');seen=[];await ask('no solo los de ida, quiero todos los vuelos');
  expect(seen[0]!.notes.map(n=>n.path).sort()).toEqual(['Europa/Pasajes/Vuelo ida','Europa/Pasajes/Vuelo vuelta']);
  expect(seen[0]!.question).toContain('Corrección del usuario: no solo los de ida');
  expect(await lastStored()).toBe('[Búsqueda en notas (seguimiento) «vuelo»: Europa/Pasajes/Vuelo ida; Europa/Pasajes/Vuelo vuelta]');
});
it('without a notes search in the last 12 turns previa is ignored and q is searched as usual',async()=>{
  for(let i=0;i<12;i++){next={kind:'reply',text:'ok'};await ask(`charla ${i}`);}
  search('tren','si');seen=[];await ask('no separaste con •');
  expect(seen[0]!.question).toBe('no separaste con •');
  expect(seen[0]!.notes.map(n=>n.path)).toEqual(['Europa/Pasajes/Pasaje tren']);
});
it('a stored path that no longer exists is omitted and reported',async()=>{
  search('vuelo');await ask('los vuelos');
  const vuelta=files.get('Europa/Pasajes/Vuelo vuelta.md')!;files.delete('Europa/Pasajes/Vuelo vuelta.md');
  search('vuelo','si');seen=[];const out=await ask('ponelo en una lista');
  expect(seen[0]!.notes.map(n=>n.path)).toEqual(['Europa/Pasajes/Vuelo ida']);
  expect(out).toContain('Europa/Pasajes/Vuelo vuelta');expect(out).toContain('omití');
  files.set('Europa/Pasajes/Vuelo vuelta.md',vuelta);
});
it('the history keeps only queries, paths and the user messages, never note text or answers',async()=>{
  for(const row of await allStored()) {
    expect(String(row.reply_text)).not.toContain('SECRETO');expect(String(row.reply_text)).not.toContain('Respuesta simulada');
    expect(String(row.input_text)).not.toContain('SECRETO');
  }
});
it('a request with a new object is a new search even if the interpreter marks it as a follow-up',async()=>{
  search('vuelo ida');await ask('pasame los vuelos de ida');
  search('tren','si');seen=[];await ask('Mostrame las trenes completos del viaje, separá todo con •');
  expect(seen[0]!.notes.map(n=>n.path)).toEqual(['Europa/Pasajes/Pasaje tren']);
  expect(seen[0]!.question).toBe('Mostrame las trenes completos del viaje, separá todo con •');
  expect(await lastStored()).toBe('[Búsqueda en notas «tren»: Europa/Pasajes/Pasaje tren]');
});
it('the channel reply has plain links and a short «Notas:» line',async()=>{
  reply='Tus vuelos: [Abrir en Gmail](https://mail.google.com/x)\nNotas: Europa/Pasajes/Vuelo vuelta; Europa/Pasajes/Vuelo ida; Inventada';
  try{search('vuelo');expect(await ask('decime los vuelos')).toBe('Tus vuelos: Abrir en Gmail: https://mail.google.com/x\nNotas: Europa/Pasajes/Vuelo vuelta; Europa/Pasajes/Vuelo ida');}
  finally{reply='Respuesta simulada';}
});
