import { createHash } from 'node:crypto';
import { afterAll,beforeAll,beforeEach,expect,it } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { adapter,migrate,seed,ownerA,ownerB } from './helpers/database.js';
import { asUser } from '../src/providers/database.js';
import { GitHubHttp,vaultPath,noteFileName } from '../src/notes/github.js';
import { NotesService,applyEdit } from '../src/notes/service.js';
import { ConversationEngine } from '../src/assistant/conversation.js';
import { ScriptedInterpreter } from './helpers/scripted-llm.js';
import { corpus } from './fixtures/agenda-corpus.js';
import { createGitData } from './helpers/fake-git-data.js';
import type { AssistantContext,Interpretation,LlmPort } from '../src/assistant/contracts.js';

// In-memory GitHub: a repository is only files; folders exist because files live in them (as in Git).
const sha1=(s:string)=>createHash('sha1').update(s).digest('hex');
let files:Map<string,string>;let commits:Array<{sha:string;files:Array<{filename:string;status:string}>}>;
let calls:Array<{method:string;path:string}>;let repoPrivate=true;let counter=0;
const head=()=>commits.at(-1)!.sha;
const gitData=createGitData(()=>({files,commits}));
const commit=(changed:Array<{filename:string;status:string}>)=>{const sha=sha1(`commit-${counter++}`);commits.push({sha,files:changed});return sha;};
const folders=()=>new Set([...files.keys()].flatMap(p=>p.split('/').slice(0,-1).map((_,i,a)=>a.slice(0,i+1).join('/'))));
const external=(path:string,text:string)=>{const status=files.has(path)?'modified':'added';files.set(path,text);commit([{filename:path,status}]);};
const json=(body:unknown,status=200)=>new Response(JSON.stringify(body),{status,headers:{'content-type':'application/json'}});
const fetcher:typeof fetch=async(input,init={})=>{
  const url=new URL(String(input));const method=init.method??'GET';
  if(url.hostname!=='api.github.com')throw new Error('unexpected_host');
  const path=decodeURIComponent(url.pathname);calls.push({method,path});
  const repo='/repos/user/vault';
  if(path==='/repos/user/vault')return json({full_name:'user/vault',private:repoPrivate,permissions:{push:true}});
  if(path==='/repos/figueroamatias/nexo-bot')return json({full_name:'figueroamatias/nexo-bot',private:true});
  if(!path.startsWith(repo))return json({},404);
  const rest=path.slice(repo.length);
  if(rest==='/branches/main')return json({commit:{sha:head()}});
  if(rest.startsWith('/git/trees/')) {
    const tree=[...[...folders()].map(p=>({path:p,type:'tree',sha:sha1(p)})),...[...files].map(([p,t])=>({path:p,type:'blob',sha:sha1(t),size:t.length}))];
    return json({truncated:false,tree});
  }
  if(rest.startsWith('/git/blobs/')) {
    const text=[...files.values()].find(t=>sha1(t)===rest.slice('/git/blobs/'.length));
    return text===undefined?json({},404):json({content:Buffer.from(text).toString('base64'),encoding:'base64'});
  }
  const gitResponse=gitData.handle(rest,method,init.body);if(gitResponse)return gitResponse;
  if(rest.startsWith('/contents/')) {
    const file=rest.slice('/contents/'.length);
    if(method==='GET')return files.has(file)?json({type:'file',sha:sha1(files.get(file)!),content:Buffer.from(files.get(file)!).toString('base64'),encoding:'base64'}):json({},404);
    const body=JSON.parse(String(init.body)) as {content:string;sha?:string;branch:string};
    if(body.branch!=='main')return json({},422);
    if(files.has(file)&&!body.sha)return json({},422);
    if(body.sha&&(!files.has(file)||sha1(files.get(file)!)!==body.sha))return json({},409);
    const status=files.has(file)?'modified':'added';files.set(file,Buffer.from(body.content,'base64').toString('utf8'));
    return json({commit:{sha:commit([{filename:file,status}])}});
  }
  const compare=/^\/compare\/([a-f0-9]{40})\.\.\.([a-f0-9]{40})$/.exec(rest);
  if(compare) {
    const from=commits.findIndex(c=>c.sha===compare[1]);if(from<0)return json({},404);
    // Like GitHub: commits oldest first, paginated; total_commits counts the whole range.
    const range=commits.slice(from+1),per=Number(url.searchParams.get('per_page')??250),page=Number(url.searchParams.get('page')??1);
    return json({status:range.length?'ahead':'identical',total_commits:range.length,commits:range.slice((page-1)*per,page*per).map(c=>({sha:c.sha}))});
  }
  const one=/^\/commits\/([a-f0-9]{40})$/.exec(rest);
  if(one)return json({files:commits.find(c=>c.sha===one[1])?.files??[]});
  return json({},404);
};

let db:PGlite;let notes:NotesService;let ctx:AssistantContext;let next:Interpretation;let seq=0;
const token='github_pat_fake_token_for_tests_only';
const key=Buffer.alloc(32,7).toString('base64');
const engine=()=>new ConversationEngine(adapter(db),new ScriptedInterpreter(corpus,()=>next),undefined,{notes,llmBudgetTokens:100});
const say=(text:string)=>engine().respond(ctx,{id:`m-${seq++}`,text,kind:'text',receivedAt:new Date()});
const puts=()=>calls.filter(c=>c.method!=='GET');
beforeAll(async()=>{
  db=new PGlite();await migrate(db);await seed(db);
  await db.exec(`INSERT INTO nexo.usage_budgets(owner_id,metric,unit,limit_amount) SELECT owner_id,'llm_tokens','tokens',100000 FROM (VALUES(NULL::uuid),('${ownerA}'::uuid),('${ownerB}'::uuid)) owners(owner_id)`);
  const rows=(await db.query<{owner_id:string;id:string;identity_id:string}>('INSERT INTO nexo.conversations(owner_id,identity_id) SELECT owner_id,id FROM nexo.channel_identities RETURNING owner_id,id,identity_id')).rows;
  const row=rows.find(r=>r.owner_id===ownerA)!;ctx={userId:ownerA,conversationId:row.id,identityId:row.identity_id};
});
beforeEach(async()=>{
  files=new Map([
    ['Facultad/Física.md','---\ntags: [parcial]\n---\n# Física\nParcial de física el 20/11/2026 en el aula 4. Ver [[Apuntes]].\n'],
    ['Facultad/Apuntes.md','Apuntes de clase\n'],
    ['Personal/Ideas.md','Ideas sueltas\n'],
    ['.obsidian/app.json','{}'],
  ]);
  commits=[];counter=0;commit([]);calls=[];repoPrivate=true;
  await db.exec('RESET ROLE; DELETE FROM nexo.notes_changes; DELETE FROM nexo.notes_write_attempts; DELETE FROM nexo.notes_connections; DELETE FROM nexo.assistant_operations; DELETE FROM nexo.assistant_turns; DELETE FROM nexo.usage_reservations; UPDATE nexo.usage_budgets SET allocated_amount=0; SET ROLE nexo_runtime');
  notes=new NotesService(adapter(db),{encryptionKey:key,forbiddenRepos:['figueroamatias/nexo-bot']},new GitHubHttp(fetcher,async()=>{}));
  await notes.connect(ownerA,{repo:'user/vault',branch:'main',root:'',token});calls=[];
});
afterAll(async()=>{await db.close();});

it('connects only private non-code repositories and stores the token encrypted per owner',async()=>{
  await expect(notes.connect(ownerA,{repo:'figueroamatias/nexo-bot',branch:'main',root:'',token})).rejects.toThrow('permission');
  repoPrivate=false;
  await expect(notes.connect(ownerA,{repo:'user/vault',branch:'main',root:'',token})).rejects.toThrow('permission');
  await db.exec('RESET ROLE');
  const stored=(await db.query<{credentials:string}>('SELECT credentials FROM nexo.notes_connections')).rows;
  await db.exec('SET ROLE nexo_runtime');
  expect(stored).toHaveLength(1);expect(stored[0]!.credentials).not.toContain(token);
  await expect(asUser(adapter(db),ownerB,c=>notes.connection(c,ownerB))).rejects.toThrow('not_connected');
});
it('rejects traversal, hidden folders and folder separators in titles',()=>{
  for(const bad of ['../x.md','Facultad/../x.md','/abs.md','.obsidian/app.md','Facultad/.git/x.md','a\\b.md','C:/x.md','nota.txt','a//b.md'])
    expect(()=>vaultPath(bad,'note'),bad).toThrow('invalid');
  expect(vaultPath('Facultad/Física.md','note')).toBe('Facultad/Física.md');
  expect(()=>noteFileName('Facultad/otra')).toThrow('invalid');
  expect(noteFileName('Resumen')).toBe('Resumen.md');
});
it('finds a date in a note using other date formats, and lists folders without hidden ones',async()=>{
  // C56: Gemini answers with the structured agenda for 20/11 and kind «parciales»; Calendar is not connected here, notes are.
  const found=await say('¿qué parciales tengo el 20 de noviembre?');
  expect(found).toContain('Nota «Facultad/Física»:');expect(found).not.toContain('.md');expect(found).toContain('20/11/2026');
  next={kind:'query',query:{type:'notes.list',fields:{folder:''}}};
  const listed=await say('¿qué carpetas tengo?');
  expect(listed).toContain('Facultad');expect(listed).not.toContain('.obsidian');
  expect(puts()).toHaveLength(0);
});
it('reads a note preserving frontmatter and links, without replaying it to the model',async()=>{
  next={kind:'query',query:{type:'notes.get',fields:{noteId:'Facultad/Física.md'}}};
  const shown=await say('mostrame la nota de física');
  expect(shown).toContain('tags: [parcial]');expect(shown).toContain('[[Apuntes]]');
  const stored=(await asUser(adapter(db),ownerA,c=>c.query('SELECT reply_text FROM nexo.assistant_turns WHERE owner_id=$1 ORDER BY sequence DESC LIMIT 1',[ownerA]))).rows[0];
  expect(String(stored?.reply_text)).toBe('[Nota mostrada: Facultad/Física.md]');
});
it('creates a note in an existing folder only after explicit confirmation, once',async()=>{
  const before=folders();
  next={kind:'draft',draft:{type:'notes.create',fields:{folder:'Facultad',title:'Resumen',body:'Temas del parcial'}}};
  const preview=await say('creá una nota Resumen en Facultad');
  expect(preview).toContain('Carpeta: Facultad');expect(preview).not.toContain('Carpeta nueva');expect(preview).toContain('¿Lo confirmás?');
  expect(puts()).toHaveLength(0);expect(files.has('Facultad/Resumen.md')).toBe(false);
  const done=await say('sí');
  expect(done).toContain('Creé la nota Facultad/Resumen en GitHub');
  expect(files.get('Facultad/Resumen.md')).toBe('Temas del parcial\n');
  expect(await say('sí')).toBe('No tengo nada pendiente para confirmar.');
  expect(puts()).toHaveLength(1);expect(folders()).toEqual(before);
});
it('creates folders only after a preview that flags them, never by surprise',async()=>{
  const before=folders();
  next={kind:'draft',draft:{type:'notes.create',fields:{folder:'Nueva',title:'X',body:'x'}}};
  const preview=await say('creá una nota en Nueva');
  expect(preview).toContain('⚠️ Carpeta nueva (se crea solo si confirmás): Nueva');expect(puts()).toHaveLength(0);
  expect(await say('cancelar')).toContain('cancelé');expect(folders().has('Nueva')).toBe(false);
  // A draft for an existing folder never turns into a silent folder creation.
  next={kind:'draft',draft:{type:'notes.create',fields:{folder:'Personal',title:'Tarea',body:'x'}}};
  expect(await say('creá Tarea en Personal')).not.toContain('Carpeta nueva');
  files.delete('Personal/Ideas.md');commit([{filename:'Personal/Ideas.md',status:'removed'}]);
  expect(await say('sí')).toContain('no la creo sin que lo confirmes');
  expect(puts()).toHaveLength(0);expect(folders().has('Personal')).toBe(false);
  for(const folder of before)if(folder!=='Personal')expect(folders().has(folder)).toBe(true);
  next={kind:'draft',draft:{type:'notes.create',fields:{folder:'../Facultad',title:'X',body:'x'}}};
  expect(await say('creá una nota fuera del vault')).toContain('inválidos');
  next={kind:'draft',draft:{type:'notes.folder',fields:{folder:'.obsidian/plugins'}}};
  expect(await say('creá una carpeta oculta')).toContain('inválidos');
});
it('creates a confirmed folder under the preferred base, alone or with its first note',async()=>{
  await asUser(adapter(db),ownerA,c=>c.query(`INSERT INTO nexo.assistant_memories(owner_id,identity_id,conversation_id,category,topic,key_hash,value,source,source_message_id,source_at,confidence,updated_at)
    VALUES($1,$2,$3,'preference','notes.default_folder','a980e4944f463584f26cf8da2ab53332504a3da573de57c0514f5f386c57c723','Facultad','explicit_user','m-folder',now(),1,now())`,[ownerA,ctx.identityId,ctx.conversationId]));
  next={kind:'draft',draft:{type:'notes.folder',fields:{folder:'Arqui de Compu 2'}}};
  expect(await say('creá la carpeta Arqui de Compu 2')).toContain('⚠️ Carpeta nueva (se crea solo si confirmás): Facultad/Arqui de Compu 2');
  expect(await say('sí')).toContain('Creé la carpeta Facultad/Arqui de Compu 2');
  expect(files.has('Facultad/Arqui de Compu 2/.gitkeep')).toBe(false);
  expect(files.get('Facultad/Arqui de Compu 2/Arqui de Compu 2.md')).toContain('tipo: indice');
  next={kind:'draft',draft:{type:'notes.folder',fields:{folder:'arqui de compu 2'}}};
  expect(await say('creá la carpeta arqui de compu 2')).toContain('ya existe');
  next={kind:'draft',draft:{type:'notes.create',fields:{folder:'Sistemas',title:'Parcial',body:'Parcial de Sistemas: 01/12/2026'}}};
  expect(await say('anotá el parcial de sistemas')).toContain('Carpeta nueva (se crea solo si confirmás): Facultad/Sistemas');
  expect(await say('Perfecto')).toContain('Creé la nota Facultad/Sistemas/Parcial en la carpeta nueva Facultad/Sistemas');
  expect(files.get('Facultad/Sistemas/Parcial.md')).toBe('Parcial de Sistemas: 01/12/2026\n');
  // With an explicit location the preference does not apply.
  next={kind:'draft',draft:{type:'notes.folder',fields:{folder:'Personal/Viajes'}}};
  expect(await say('creá Personal/Viajes')).toContain('Carpeta nueva (se crea solo si confirmás): Personal/Viajes');
});
it('edits a note after confirmation, appending and keeping frontmatter on replace',async()=>{
  next={kind:'draft',draft:{type:'notes.update',fields:{noteId:'Facultad/Apuntes.md',body:'Nueva clase'}}};
  const preview=await say('agregá nueva clase a apuntes');
  expect(preview).toContain('Modo (agregar al final o reemplazar el cuerpo): agregar');expect(puts()).toHaveLength(0);
  expect(await say('sí')).toContain('Actualicé la nota Facultad/Apuntes en GitHub');
  expect(files.get('Facultad/Apuntes.md')).toBe('Apuntes de clase\n\nNueva clase\n');
  expect(applyEdit('---\na: 1\n---\nviejo\n','nuevo','reemplazar')).toBe('---\na: 1\n---\nnuevo\n');
});
it('refuses to overwrite a note changed externally after the preview and asks for a decision',async()=>{
  next={kind:'draft',draft:{type:'notes.update',fields:{noteId:'Facultad/Apuntes.md',body:'Mío',mode:'reemplazar'}}};
  await say('reemplazá apuntes');
  external('Facultad/Apuntes.md','Editado desde Obsidian\n');
  const reply=await say('sí');
  expect(reply).toContain('No la sobrescribí');
  expect(files.get('Facultad/Apuntes.md')).toBe('Editado desde Obsidian\n');expect(puts()).toHaveLength(0);
});
it('detects external changes incrementally and ignores its own commits (no loops)',async()=>{
  next={kind:'query',query:{type:'notes.sync',fields:{}}};
  expect(await say('¿cambió algo en mis notas?')).toContain('No hay cambios externos');
  next={kind:'draft',draft:{type:'notes.update',fields:{noteId:'Facultad/Apuntes.md',body:'Desde Nexo'}}};
  await say('agregá a apuntes');await say('sí');
  external('Personal/Ideas.md','Ideas sueltas\nOtra idea\n');
  external('.obsidian/app.json','{"x":1}');
  next={kind:'query',query:{type:'notes.sync',fields:{}}};
  const changes=await say('¿cambió algo?');
  expect(changes).toContain('Personal/Ideas (modificada)');
  expect(changes).not.toContain('Apuntes');expect(changes).not.toContain('.obsidian');
  expect(await say('¿y ahora?')).toContain('No hay cambios externos');
  const recorded=(await asUser(adapter(db),ownerA,c=>c.query('SELECT path FROM nexo.notes_changes WHERE owner_id=$1',[ownerA]))).rows.map(r=>r.path);
  expect(recorded).toEqual(['Personal/Ideas.md']);
});
it('keeps notes isolated per owner',async()=>{
  await db.exec('RESET ROLE');
  const other=(await db.query<{id:string;identity_id:string}>('SELECT id,identity_id FROM nexo.conversations WHERE owner_id=$1',[ownerB])).rows[0]!;
  await db.exec('SET ROLE nexo_runtime');
  next={kind:'query',query:{type:'notes.search',fields:{q:'física'}}};
  const reply=await engine().respond({userId:ownerB,conversationId:other.id,identityId:other.identity_id},{id:`b-${seq++}`,text:'buscá física',kind:'text',receivedAt:new Date()});
  expect(reply).toContain('no están conectadas');expect(calls).toHaveLength(0);
});
it('pages through many external commits without skipping and reports a rewritten history',async()=>{
  for(let i=0;i<35;i++)external(`Personal/Diario ${String(i).padStart(2,'0')}.md`,`Día ${i}\n`);
  next={kind:'query',query:{type:'notes.sync',fields:{}}};
  const first=await say('¿cambió algo?');
  expect(first).toContain('Hay más cambios');expect(first).toContain('Personal/Diario 29 (');expect(first).not.toContain('Diario 30');
  const second=await say('¿y el resto?');
  expect(second).toContain('Personal/Diario 34 (');expect(second).not.toContain('Hay más cambios');
  const recorded=(await asUser(adapter(db),ownerA,c=>c.query('SELECT count(*)::int AS n FROM nexo.notes_changes WHERE owner_id=$1',[ownerA]))).rows[0];
  expect(recorded?.n).toBe(35);
  // Force push: the stored cursor no longer exists in the history.
  commits.splice(1,commits.length);external('Personal/Ideas.md','Reescrito\n');
  expect(await say('¿cambió algo?')).toContain('historial del repositorio fue reescrito');
});
it('keeps snippets aligned with decomposed accents and out of the stored history',async()=>{
  files.set('Personal/Viaje.md','Café con amigos. Reunión el lunes 01/12/2026 por la tarde.\n');
  next={kind:'query',query:{type:'notes.search',fields:{q:'01/12/2026'}}};
  const found=await say('buscá 01/12/2026');
  expect(found).toContain('«Café con amigos. Reunión el lunes 01/12/2026 por la tarde.»');
  const stored=(await asUser(adapter(db),ownerA,c=>c.query('SELECT reply_text FROM nexo.assistant_turns WHERE owner_id=$1 ORDER BY sequence DESC LIMIT 1',[ownerA]))).rows[0];
  expect(String(stored?.reply_text)).toContain('- Personal/Viaje');expect(String(stored?.reply_text)).not.toContain('Reunión');
});
it('corrects the edit mode deterministically and refuses renames',async()=>{
  next={kind:'draft',draft:{type:'notes.update',fields:{noteId:'Facultad/Apuntes.md',body:'Solo esto'}}};
  await say('agregá a apuntes');
  expect(await say('cambiá el modo a reemplazar')).toContain('reemplazar');
  await say('sí');expect(files.get('Facultad/Apuntes.md')).toBe('Solo esto\n');
  next={kind:'draft',draft:{type:'notes.update',fields:{noteId:'Facultad/Apuntes.md',title:'Otro',body:'x'}}};
  expect(await say('renombrá apuntes')).toContain('No renombro notas');
  expect(files.has('Facultad/Otro.md')).toBe(false);
});
it('leaves no write attempt when a pre-write check refuses',async()=>{
  next={kind:'draft',draft:{type:'notes.update',fields:{noteId:'Facultad/Apuntes.md',body:'Mío'}}};
  await say('agregá a apuntes');external('Facultad/Apuntes.md','Cambiado afuera\n');
  expect(await say('sí')).toContain('No la sobrescribí');
  const attempts=(await asUser(adapter(db),ownerA,c=>c.query('SELECT count(*)::int AS n FROM nexo.notes_write_attempts WHERE owner_id=$1',[ownerA]))).rows[0];
  expect(attempts?.n).toBe(0);
});
it('matches keywords in any order across path and text, once per note',async()=>{
  files.set('Facultad/Analisis 3/Fecha Parcial.md','Parcial de física el 20/11/2026\n');
  files.set('Facultad/Analisis 2023.md','Nada que ver\n');
  // C21: the agenda path (Calendar + notes, kind «parcial» validated) also quotes the dated line once per note.
  const found=await say('¿cuándo es el parcial de análisis 3?');
  expect(found).toContain('- Nota «Facultad/Analisis 3/Fecha Parcial»: «Parcial de física el 20/11/2026»');
  expect(found.match(/Fecha Parcial/g)).toHaveLength(1);expect(found).not.toContain('Analisis 2023');
  next={kind:'query',query:{type:'notes.search',fields:{q:'parcial química'}}};
  expect(await say('buscá parcial de química')).toContain('Lo más parecido');
});
it('agenda retrieval preserves the dated line and title without promoting parcial to an unrelated final mention',async()=>{
  files.set('Facultad/Analisis 3/Fecha Parcial.md','# Fecha Parcial\nParcial de Análisis 3: 20/11/2026\nEl final se define después.\n');
  const found=await asUser(adapter(db),ownerA,c=>notes.findDates(c,ctx,'analisis 3'));
  expect(found.results).toEqual([{path:'Facultad/Analisis 3/Fecha Parcial',snippet:'Parcial de Análisis 3: 20/11/2026',excerpt:'Parcial de Análisis 3: 20/11/2026',datedLines:['Parcial de Análisis 3: 20/11/2026'],datedContext:[undefined],omittedLines:0}]);
  expect(found.results[0]!.excerpt).not.toContain('final');
});
it('agenda retrieval gives a bare dated line the nearest line above that names it (literal), and none to self-describing lines',async()=>{
  files.set('Facultad/Fisica/Fechas.md','# Final de Física\n\nFecha: 21 de noviembre, 9 hs\nAula 3\n## Recuperatorio\n- **Fecha:** 05/12/2026\nParcial de Física: 28/11/2026\n');
  const found=await asUser(adapter(db),ownerA,c=>notes.findDates(c,ctx,'fisica'));
  const hit=found.results.find(h=>h.path==='Facultad/Fisica/Fechas')!;
  expect(hit.datedLines).toEqual(['Fecha: 21 de noviembre, 9 hs','- **Fecha:** 05/12/2026','Parcial de Física: 28/11/2026']);
  expect(hit.datedContext).toEqual(['Final de Física','Recuperatorio',undefined]);
});
it('agenda retrieval keeps every dated line and its literal kind; safe limits count omissions without hiding later short lines',async()=>{
  const first='Parcial de Análisis 3: 20/11/2026',second='Final de Análisis 3: 10 de diciembre de 2026';
  files.set('Facultad/Analisis 3/Fechas.md',`# Fechas\n${first}\nTexto conceptual sin fecha\n${second}\n`);
  let found=await asUser(adapter(db),ownerA,c=>notes.findDates(c,ctx,'analisis 3'));
  expect(found.results[0]!.datedLines).toEqual([first,second]);expect(found.results[0]!.excerpt).toBe(`${first}\n${second}`);
  expect(found.partial).toBe(false);expect(found.results[0]!.excerpt).not.toContain('Texto conceptual');
  files.set('Facultad/Analisis 3/Fechas.md',`20/11/2026 ${'x'.repeat(1900)}\n${second}\n`);
  found=await asUser(adapter(db),ownerA,c=>notes.findDates(c,ctx,'analisis 3'));
  expect(found.results[0]!.datedLines).toEqual([second]);expect(found.results[0]!.omittedLines).toBe(1);expect(found.partial).toBe(true);
  files.set('Facultad/Analisis 3/Fechas.md',Array.from({length:25},(_,i)=>`Parcial ${i}: 20/11/2026`).join('\n'));
  found=await asUser(adapter(db),ownerA,c=>notes.findDates(c,ctx,'analisis 3'));
  expect(found.results[0]!.datedLines).toHaveLength(20);expect(found.results[0]!.omittedLines).toBe(5);expect(found.partial).toBe(true);
});
it('answers in natural language from the found notes, keeps only paths in history and falls back on failure',async()=>{
  files.set('Facultad/Analisis 3/Fecha Parcial.md','Parcial de física el 20/11/2026\n');
  const seen:Array<{question:string;notes:Array<{path:string;text:string}>}>=[];
  let fail=false,claim=false;
  const answerer={answer:async(input:{question:string;notes:Array<{path:string;text:string}>})=>{seen.push(input);if(fail)throw new Error('llm_rate_limited');
    return claim?'Listo, creé la nota.':'Según Facultad/Analisis 3/Fecha Parcial, el parcial es el 20/11/2026 (ojo: la nota dice física).';}};
  const smart=()=>new ConversationEngine(adapter(db),{interpret:async()=>next} as LlmPort,undefined,{notes,notesAnswer:answerer,llmBudgetTokens:100});
  const ask=(text:string)=>smart().respond(ctx,{id:`a-${seq++}`,text,kind:'text',receivedAt:new Date()});
  next={kind:'query',query:{type:'notes.search',fields:{q:'parcial análisis 3'}}};
  expect(await ask('¿qué dice la nota de análisis 3?')).toBe('Según Facultad/Analisis 3/Fecha Parcial, el parcial es el 20/11/2026 (ojo: la nota dice física).');
  expect(seen[0]!.question).toBe('¿qué dice la nota de análisis 3?');expect(seen[0]!.notes[0]!.text).toContain('20/11/2026');
  const stored=(await asUser(adapter(db),ownerA,c=>c.query('SELECT reply_text FROM nexo.assistant_turns WHERE owner_id=$1 ORDER BY sequence DESC LIMIT 1',[ownerA]))).rows[0];
  expect(String(stored?.reply_text)).toBe('[Búsqueda en notas «parcial análisis 3»: Facultad/Analisis 3/Fecha Parcial]');
  fail=true;expect(await ask('¿y de nuevo?')).toContain('Encontré:');
  fail=false;claim=true;expect(await ask('¿y ahora?')).toContain('Encontré:');
  next={kind:'query',query:{type:'notes.search',fields:{q:'inexistente'}}};const before=seen.length;
  expect(await ask('buscá inexistente')).toBe('No encontré notas con esas palabras.');expect(seen.length).toBe(before);
  expect(puts()).toHaveLength(0);
});
it('accepts note ids without the .md extension',async()=>{
  next={kind:'query',query:{type:'notes.get',fields:{noteId:'Facultad/Apuntes'}}};
  expect(await say('mostrame apuntes')).toContain('Nota: Facultad/Apuntes\nApuntes de clase');
});
it('treats «Perfecto» as approval only while a proposal is pending and blocks false «registré» claims',async()=>{
  next={kind:'draft',draft:{type:'notes.update',fields:{noteId:'Facultad/Apuntes',body:'Final de Análisis 3: 20/11/2026 a las 09:00'}}};
  await say('anotá el final de análisis 3');
  // Gemini would reply with a false success claim; the deterministic approval never reaches it.
  next={kind:'reply',text:'Listo, registré la nota. ¿Te ayudo con algo más?'};
  expect(await say('Perfecto')).toContain('Actualicé la nota Facultad/Apuntes');
  expect(files.get('Facultad/Apuntes.md')).toContain('Final de Análisis 3: 20/11/2026 a las 09:00');
  // Without a pending proposal, «perfecto» is ordinary chat and a claimed save is replaced.
  expect(await say('perfecto')).toBe('Todavía no hice ese cambio. Puedo prepararlo para que lo confirmes.');
  next={kind:'draft',draft:{type:'notes.update',fields:{noteId:'Facultad/Apuntes',body:'otra'}}};await say('agregá otra');
  next={kind:'reply',text:'Listo, guardé la fecha.'};
  expect(await say('genial, gracias')).toBe('Todavía no hice ese cambio. Si querés que lo haga, respondé «sí» a la propuesta.');
  next={kind:'reply',text:'¿Querés que lo agregue a la nota de Apuntes?'};
  expect(await say('no sé')).toBe('¿Querés que lo agregue a la nota de Apuntes?');
  expect(puts()).toHaveLength(1);
});
it('finds a note by its name in any folder and asks when the name is ambiguous',async()=>{
  next={kind:'draft',draft:{type:'notes.update',fields:{noteId:'física',body:'llevar calculadora'}}};
  expect(await say('agregá a la nota física: llevar calculadora')).toContain('Nota: Facultad/Física');
  expect(await say('sí')).toContain('Actualicé la nota Facultad/Física');
  files.set('Personal/Apuntes.md','otros\n');
  next={kind:'draft',draft:{type:'notes.update',fields:{noteId:'Apuntes',body:'x'}}};
  expect(await say('agregá a apuntes')).toContain('Decime en qué carpeta');
  next={kind:'query',query:{type:'notes.get',fields:{noteId:'Facultad/Apuntes'}}};
  expect(await say('mostrame Facultad/Apuntes')).toContain('Nota: Facultad/Apuntes');
  next={kind:'draft',draft:{type:'notes.update',fields:{noteId:'No Existe',body:'x'}}};
  expect(await say('agregá a no existe')).toContain('No encontré una nota con ese nombre');
});
