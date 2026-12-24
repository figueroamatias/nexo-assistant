import { createHash } from 'node:crypto';
import { afterAll,beforeAll,beforeEach,describe,expect,it } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { adapter,migrate,seed,ownerA } from './helpers/database.js';
import { asUser } from '../src/providers/database.js';
import { GitHubHttp } from '../src/notes/github.js';
import { NotesService,indexNote,indexPath } from '../src/notes/service.js';
import { ConversationEngine,purgeConversationContext } from '../src/assistant/conversation.js';
import { HybridMemory,MemoryService } from '../src/assistant/memory.js';
import { ScriptedInterpreter } from './helpers/scripted-llm.js';
import { createGitData,type GitDataHooks } from './helpers/fake-git-data.js';
import type { AssistantContext,Interpretation } from '../src/assistant/contracts.js';

// Synthetic repository only: no real names, IDs or tokens. Folders exist because files live in them, as in Git.
const sha1=(s:string)=>createHash('sha1').update(s).digest('hex');
let files:Map<string,string>;let commits:Array<{sha:string;files:Array<{filename:string;status:string}>}>;
let calls:Array<{method:string;path:string}>;let counter=0;let hooks:GitDataHooks;
const head=()=>commits.at(-1)!.sha;
const folders=()=>new Set([...files.keys()].flatMap(p=>p.split('/').slice(0,-1).map((_,i,a)=>a.slice(0,i+1).join('/'))));
const external=(path:string,text:string)=>{const status=files.has(path)?'modified':'added';files.set(path,text);commits.push({sha:sha1(`ext-${counter++}`),files:[{filename:path,status}]});};
const json=(body:unknown,status=200)=>new Response(JSON.stringify(body),{status,headers:{'content-type':'application/json'}});
const gitData=createGitData(()=>({files,commits}),()=>hooks);
const fetcher:typeof fetch=async(input,init={})=>{
  const url=new URL(String(input));const method=init.method??'GET';
  if(url.hostname!=='api.github.com')throw new Error('unexpected_host');
  const path=decodeURIComponent(url.pathname);calls.push({method,path});
  const repo='/repos/user/vault';
  if(path==='/repos/user/vault')return json({full_name:'user/vault',private:true,permissions:{push:true}});
  if(!path.startsWith(repo))return json({},404);
  const rest=path.slice(repo.length);
  if(rest==='/branches/main')return json({commit:{sha:head()}});
  if(rest.startsWith('/git/trees/'))return json({truncated:false,tree:[...[...folders()].map(p=>({path:p,type:'tree',sha:sha1(p)})),...[...files].map(([p,t])=>({path:p,type:'blob',sha:sha1(t),size:t.length}))]});
  if(rest.startsWith('/git/blobs/')) {
    const text=[...files.values()].find(t=>sha1(t)===rest.slice('/git/blobs/'.length));
    return text===undefined?json({},404):json({content:Buffer.from(text).toString('base64'),encoding:'base64'});
  }
  const git=gitData.handle(rest,method,init.body);if(git)return git;
  if(rest.startsWith('/contents/')&&method==='PUT') {
    const file=rest.slice('/contents/'.length);
    const body=JSON.parse(String(init.body)) as {content:string;sha?:string;branch:string};
    if(files.has(file)&&!body.sha)return json({},422);
    const status=files.has(file)?'modified':'added';files.set(file,Buffer.from(body.content,'base64').toString('utf8'));
    const sha=sha1(`put-${counter++}`);commits.push({sha,files:[{filename:file,status}]});return json({commit:{sha}});
  }
  const compare=/^\/compare\/([a-f0-9]{40})\.\.\.([a-f0-9]{40})$/.exec(rest);
  if(compare) {
    const from=commits.findIndex(c=>c.sha===compare[1]);if(from<0)return json({},404);
    const range=commits.slice(from+1);
    return json({status:range.length?'ahead':'identical',total_commits:range.length,commits:range.map(c=>({sha:c.sha}))});
  }
  const one=/^\/commits\/([a-f0-9]{40})$/.exec(rest);
  if(one)return json({files:commits.find(c=>c.sha===one[1])?.files??[]});
  return json({},404);
};

let db:PGlite;let notes:NotesService;let ctx:AssistantContext;let next:Interpretation;let seq=0;let llm:ScriptedInterpreter;
const token='github_pat_fake_token_for_tests_only';
const key=Buffer.alloc(32,7).toString('base64');
const clock=()=>new Date('2026-11-25T15:00:00Z');
const engine=()=>new ConversationEngine(adapter(db),llm,undefined,{notes,memory:new HybridMemory(),llmBudgetTokens:100});
const say=(text:string)=>engine().respond(ctx,{id:`m-${seq++}`,text,kind:'text',receivedAt:new Date()});
const writes=()=>calls.filter(c=>c.method!=='GET');
const folderDraft=(folder:string):Interpretation=>({kind:'draft',draft:{type:'notes.folder',fields:{folder}}});
const noteDraft=(folder:string,title:string,body:string):Interpretation=>({kind:'draft',draft:{type:'notes.create',fields:{folder,title,body}}});
const attempts=async()=>(await asUser(adapter(db),ownerA,c=>c.query('SELECT operation_key,path,status,commit_sha FROM nexo.notes_write_attempts ORDER BY created_at,operation_key'))).rows as Array<{operation_key:string;path:string;status:string;commit_sha:string|null}>;
const connect=async(options:{atomic?:boolean}={})=>{
  notes=new NotesService(adapter(db),{encryptionKey:key,now:clock,...options},new GitHubHttp(fetcher,async()=>{}));
  await notes.connect(ownerA,{repo:'user/vault',branch:'main',root:'',token});calls=[];
};
beforeAll(async()=>{
  db=new PGlite();await migrate(db);await seed(db);
  await db.exec(`INSERT INTO nexo.usage_budgets(owner_id,metric,unit,limit_amount) SELECT owner_id,'llm_tokens','tokens',100000 FROM (VALUES(NULL::uuid),('${ownerA}'::uuid)) owners(owner_id)`);
  const row=(await db.query<{owner_id:string;id:string;identity_id:string}>('INSERT INTO nexo.conversations(owner_id,identity_id) SELECT owner_id,id FROM nexo.channel_identities WHERE owner_id=$1 RETURNING owner_id,id,identity_id',[ownerA])).rows[0]!;
  ctx={userId:ownerA,conversationId:row.id,identityId:row.identity_id};
});
beforeEach(async()=>{
  files=new Map([
    ['Facultad/Análisis 3/Límites.md','# Límites\n'],
    ['Facultad/Física.md','# Física\n'],
    ['Matias/Diario.md','# Diario\n'],
    ['Personal/Viejo/.gitkeep',''],
    ['Deep/a/b/c/d/Nota.md','# Nota\n'],
    ['.obsidian/app.json','{}'],
  ]);
  commits=[{sha:sha1('root'),files:[]}];counter=0;hooks={};calls=[];
  llm=new ScriptedInterpreter([],()=>next);
  await db.exec('RESET ROLE; DELETE FROM nexo.notes_changes; DELETE FROM nexo.notes_write_attempts; DELETE FROM nexo.notes_connections; DELETE FROM nexo.assistant_memories; DELETE FROM nexo.assistant_operations; DELETE FROM nexo.assistant_turns; DELETE FROM nexo.usage_reservations; UPDATE nexo.usage_budgets SET allocated_amount=0; SET ROLE nexo_runtime');
  await connect();
});
afterAll(async()=>{await db.close();});

describe('index note',()=>{
  it('names the index after the last segment and keeps the body minimal',()=>{
    expect(indexPath('Facultad/Análisis 3/Parciales')).toBe('Facultad/Análisis 3/Parciales/Parciales.md');
    expect(indexNote('Facultad/Análisis 3','2026-11-25')).toBe('---\ntipo: indice\n---\n# Análisis 3\n\nCarpeta creada por Nexo el 2026-11-25.\n');
  });
});

describe('creating folders',()=>{
  it('previews the full path and the index, writes nothing before the yes, then makes one atomic commit',async()=>{
    next=folderDraft('Facultad/Análisis 3/Parciales');
    const preview=await say('Creá la carpeta Parciales dentro de Facultad/Análisis 3');
    expect(preview).toContain('Carpeta: Facultad/Análisis 3/Parciales');
    expect(preview).toContain('📁 Facultad/Análisis 3/Parciales/ (nueva, con nota índice “Parciales”)');
    expect(writes()).toHaveLength(0);expect(files.has('Facultad/Análisis 3/Parciales/Parciales.md')).toBe(false);
    const before=commits.length;
    const done=await say('sí');
    expect(done).toContain('Creé la carpeta Facultad/Análisis 3/Parciales');expect(done).toContain('nota índice');
    expect(files.get('Facultad/Análisis 3/Parciales/Parciales.md')).toBe('---\ntipo: indice\n---\n# Parciales\n\nCarpeta creada por Nexo el 2026-11-25.\n');
    expect(commits.length).toBe(before+1);
    // One tree, one commit and one fast-forward update of the reference; no per-file writes and no .gitkeep.
    const base='/repos/user/vault';
    expect(writes().filter(c=>c.method==='POST'&&c.path===`${base}/git/trees`)).toHaveLength(1);
    expect(writes().filter(c=>c.method==='POST'&&c.path===`${base}/git/commits`)).toHaveLength(1);
    expect(writes().filter(c=>c.method==='PATCH')).toEqual([{method:'PATCH',path:`${base}/git/refs/heads/main`}]);
    expect(writes().some(c=>c.path.includes('/contents/'))).toBe(false);
    expect([...files.keys()].some(p=>p.endsWith('.gitkeep')&&p!=='Personal/Viejo/.gitkeep')).toBe(false);
    expect(await attempts()).toHaveLength(1);
  });
  it('writes every new level with its index in the same commit',async()=>{
    next=folderDraft('Matias/Ideas/Proyectos');
    const preview=await say('creá Matias/Ideas/Proyectos');
    expect(preview).toContain('📁 Matias/Ideas/ (nueva, con nota índice “Ideas”)');
    expect(preview).toContain('📁 Matias/Ideas/Proyectos/ (nueva, con nota índice “Proyectos”)');
    const before=commits.length;
    await say('sí');
    expect(files.has('Matias/Ideas/Ideas.md')).toBe(true);expect(files.has('Matias/Ideas/Proyectos/Proyectos.md')).toBe(true);
    expect(commits.length).toBe(before+1);expect(commits.at(-1)!.files.map(f=>f.filename).sort()).toEqual(['Matias/Ideas/Ideas.md','Matias/Ideas/Proyectos/Proyectos.md']);
    expect(writes().filter(c=>c.method==='POST'&&c.path.endsWith('/git/commits'))).toHaveLength(1);
  });
  it('asks instead of creating more than 3 new levels or going deeper than 6',async()=>{
    next=folderDraft('Matias/a/b/c/d');
    expect(await say('creá Matias/a/b/c/d')).toContain('hasta 3 niveles nuevos');
    next=folderDraft('Deep/a/b/c/d/x/y');
    expect(await say('creá Deep/a/b/c/d/x/y')).toContain('6 de profundidad');
    expect(writes()).toHaveLength(0);
  });
  it('creates a subfolder under an existing one found by its last segments',async()=>{
    next=folderDraft('Análisis 3/Parciales');
    const preview=await say('creá la subcarpeta Parciales en Análisis 3');
    expect(preview).toContain('Carpeta: Facultad/Análisis 3/Parciales');expect(preview).not.toContain('Niveles nuevos:\n📁 Facultad/Análisis 3/ ');
    await say('sí');expect(files.has('Facultad/Análisis 3/Parciales/Parciales.md')).toBe(true);
  });
  it('refuses to create a folder that exists, including old ones that only hold a .gitkeep',async()=>{
    next=folderDraft('personal/viejo');
    expect(await say('creá personal/viejo')).toContain('ya existe');
    expect(files.has('Personal/Viejo/Viejo.md')).toBe(false);expect(files.get('Personal/Viejo/.gitkeep')).toBe('');
  });
});

describe('folder resolution',()=>{
  const memorize=(value:string)=>new MemoryService(adapter(db),new HybridMemory(),purgeConversationContext)
    .save(ctx,{id:`mem-${seq++}`,text:'acordate de que …',kind:'text',receivedAt:new Date()},value);
  it('1 nickname, 2 exact path, 3 unique last segment, 4 bare new name under the default folder, 5 explicit new path',async()=>{
    // 2 and 3
    next=noteDraft('facultad/analisis 3','Resumen','x');expect(await say('guardá resumen')).toContain('Carpeta: Facultad/Análisis 3');
    next=noteDraft('Análisis 3','Resumen','x');
    const third=await say('Guardá esto en Análisis 3');
    expect(third).toContain('Carpeta: Facultad/Análisis 3');expect(third).not.toContain('Niveles nuevos');expect(third).not.toContain('Carpeta nueva');
    // 1
    expect((await memorize('alias|el análisis|folder|Facultad/Análisis 3')).saved).toBe(true);
    next=noteDraft('el análisis','Resumen','x');expect(await say('guardá en el análisis')).toContain('Carpeta: Facultad/Análisis 3');
    next=noteDraft('el análisis/Parciales','Resumen','x');expect(await say('guardá en el análisis/Parciales')).toContain('Facultad/Análisis 3/Parciales/ (nueva');
    // 4
    await asUser(adapter(db),ownerA,c=>c.query(`INSERT INTO nexo.assistant_memories(owner_id,identity_id,conversation_id,category,topic,key_hash,value,source,source_message_id,source_at,confidence,updated_at)
      VALUES($1,$2,$3,'preference','notes.default_folder','a980e4944f463584f26cf8da2ab53332504a3da573de57c0514f5f386c57c723','Facultad','explicit_user','m-folder',now(),1,now())`,[ownerA,ctx.identityId,ctx.conversationId]));
    next=noteDraft('Sistemas','Resumen','x');expect(await say('guardá en Sistemas')).toContain('📁 Facultad/Sistemas/ (nueva, con nota índice “Sistemas”)');
    // 5
    next=noteDraft('Matias/Ideas/Proyectos','Resumen','x');expect(await say('guardá en Matias/Ideas/Proyectos')).toContain('📁 Matias/Ideas/ (nueva');
    expect(writes()).toHaveLength(0);
  });
  it('asks which folder when two share the last segment, and writes nothing',async()=>{
    files.set('Matias/Análisis 3/Apuntes.md','# Apuntes\n');
    next=noteDraft('Análisis 3','Resumen','x');
    const reply=await say('Guardá esto en Análisis 3');
    expect(reply).toContain('Hay varias carpetas');expect(reply).toContain('- Facultad/Análisis 3');expect(reply).toContain('- Matias/Análisis 3');
    expect(writes()).toHaveLength(0);
    // The user answers with the full path and the normal preview follows.
    next=noteDraft('Matias/Análisis 3','Resumen','x');
    expect(await say('en la de Matias')).toContain('Carpeta: Matias/Análisis 3');
  });
  it('saves a note into an existing folder without creating anything',async()=>{
    next=noteDraft('Análisis 3','Prueba índice','texto de prueba');
    expect(await say('Guardá en Análisis 3 una nota «Prueba índice» que diga «texto de prueba»')).toContain('Carpeta: Facultad/Análisis 3');
    const before=commits.length;
    expect(await say('sí')).toContain('Creé la nota Facultad/Análisis 3/Prueba índice en GitHub');
    expect(files.get('Facultad/Análisis 3/Prueba índice.md')).toBe('texto de prueba\n');
    expect(commits.length).toBe(before+1);expect(writes()).toHaveLength(1);expect(folders().has('Facultad/Análisis 3/Prueba índice')).toBe(false);
  });
  it('creates a note in a new folder together with its index, and refuses a title that collides with it',async()=>{
    next=noteDraft('Matias/Ideas','Primera','hola');
    expect(await say('guardá primera en Matias/Ideas')).toContain('📁 Matias/Ideas/ (nueva, con nota índice “Ideas”)');
    const before=commits.length;
    expect(await say('sí')).toContain('en la carpeta nueva Matias/Ideas');
    expect(commits.length).toBe(before+1);expect(commits.at(-1)!.files.map(f=>f.filename).sort()).toEqual(['Matias/Ideas/Ideas.md','Matias/Ideas/Primera.md']);
    expect(files.get('Matias/Ideas/Primera.md')).toBe('hola\n');
    next=noteDraft('Matias/Otra','Otra','x');
    expect(await say('guardá otra en Matias/Otra')).toContain('Ya existe una nota con ese nombre');
  });
  it('rejects hidden folders, traversal and invalid characters before any GitHub call',async()=>{
    for(const folder of ['.obsidian/plugins','../Facultad','Facultad/../x','a:b','Facultad/.git','a\\b','Facultad/#x']) {
      calls=[];next=folderDraft(folder);
      expect(await say(`creá ${folder}`)).toContain('inválidos');expect(calls).toHaveLength(0);
    }
    calls=[];next=noteDraft('Facultad','../x','x');expect(await say('nota con título malo')).toContain('inválidos');expect(calls).toHaveLength(0);
    expect(writes()).toHaveLength(0);
  });
  it('costs one Gemini call per message and none for the yes',async()=>{
    next=folderDraft('Matias/Ideas');
    await say('creá Matias/Ideas');expect(llm.calls).toBe(1);
    await say('sí');expect(llm.calls).toBe(1);
  });
});

describe('atomic commit failures',()=>{
  it('reports a branch that moved between reading and writing, with nothing partial and the attempt recorded',async()=>{
    next=folderDraft('Matias/Ideas/Proyectos');await say('creá Matias/Ideas/Proyectos');
    hooks.beforePatch=()=>external('Facultad/Externa.md','otra persona');
    const reply=await say('sí');
    expect(reply).toContain('cambiaron en GitHub');expect(reply).toContain('No escribí nada');
    expect(files.has('Matias/Ideas/Ideas.md')).toBe(false);expect(files.has('Matias/Ideas/Proyectos/Proyectos.md')).toBe(false);
    expect(commits.at(-1)!.files[0]!.filename).toBe('Facultad/Externa.md');
    const rows=await attempts();expect(rows).toHaveLength(1);expect(rows[0]!.status).toBe('attempted');
  });
  it('treats a retry whose commit is already the branch tip as done, without writing again',async()=>{
    next=folderDraft('Matias/Ideas');await say('creá Matias/Ideas');
    hooks.lostResponse=true;
    expect(await say('sí')).toContain('No pude verificar el resultado');
    expect(files.has('Matias/Ideas/Ideas.md')).toBe(true);
    const [row]=await attempts();expect(row!.status).toBe('attempted');expect(row!.commit_sha).toBe(head());
    // The operation is still executing as after a crash: the same key and draft are replayed.
    const op=(await asUser(adapter(db),ownerA,c=>c.query("SELECT draft,idempotency_key FROM nexo.assistant_operations WHERE owner_id=$1 ORDER BY created_at DESC LIMIT 1",[ownerA]))).rows[0] as {draft:{type:'notes.folder';fields:Record<string,string>};idempotency_key:string};
    await db.exec("RESET ROLE; UPDATE nexo.assistant_operations SET status='executing'; SET ROLE nexo_runtime");
    hooks={};calls=[];const commitsBefore=commits.length;
    const result=await notes.execute(ctx,op.draft,op.idempotency_key);
    expect(result.text).toContain('Creé la carpeta Matias/Ideas');
    expect(writes()).toHaveLength(0);expect(commits.length).toBe(commitsBefore);
    expect((await attempts())[0]!.status).toBe('written');
    // An earlier attempt whose commit is not the tip is never repeated.
    external('Matias/Nuevo.md','x');calls=[];
    await db.exec("RESET ROLE; UPDATE nexo.notes_write_attempts SET status='attempted'; SET ROLE nexo_runtime");
    await expect(notes.execute(ctx,op.draft,op.idempotency_key)).rejects.toThrow('conflict');
    expect(writes()).toHaveLength(0);
  });
  it('does not list its own commit as an external change',async()=>{
    await notes.review(ownerA);
    next=folderDraft('Matias/Ideas/Proyectos');await say('creá Matias/Ideas/Proyectos');await say('sí');
    expect((await notes.review(ownerA))?.changes).toEqual([]);
    external('Facultad/Externa.md','x');
    expect((await notes.review(ownerA))?.changes).toEqual([{path:'Facultad/Externa.md',change:'added'}]);
  });
  it('stops on a token without Git Data access instead of falling back silently',async()=>{
    next=folderDraft('Matias/Ideas');await say('creá Matias/Ideas');
    hooks.denied=403;
    expect(await say('sí')).toContain('rechazó el permiso');
    expect(files.has('Matias/Ideas/Ideas.md')).toBe(false);expect(writes().every(c=>c.path.includes('/git/'))).toBe(true);
  });
  it('refuses a draft whose levels changed since the preview',async()=>{
    next=folderDraft('Matias/Ideas/Proyectos');await say('creá Matias/Ideas/Proyectos');
    // Somebody created Matias/Ideas meanwhile: the confirmed preview listed it as new, so only Proyectos remains and it is written.
    external('Matias/Ideas/Algo.md','x');
    expect(await say('sí')).toContain('Creé la carpeta Matias/Ideas/Proyectos');
    expect(files.has('Matias/Ideas/Ideas.md')).toBe(false);expect(files.has('Matias/Ideas/Proyectos/Proyectos.md')).toBe(true);
  });
});

describe('plan B (Contents API, one commit and one attempt per file)',()=>{
  it('writes each index as its own commit when the atomic mode is off',async()=>{
    await connect({atomic:false});
    next=folderDraft('Matias/Ideas/Proyectos');await say('creá Matias/Ideas/Proyectos');
    const before=commits.length;
    expect(await say('sí')).toContain('Creé la carpeta Matias/Ideas/Proyectos');
    expect(commits.length).toBe(before+2);expect(writes().every(c=>c.method==='PUT')).toBe(true);expect(writes()).toHaveLength(2);
    expect(files.has('Matias/Ideas/Ideas.md')).toBe(true);expect(files.has('Matias/Ideas/Proyectos/Proyectos.md')).toBe(true);
    const rows=await attempts();expect(rows).toHaveLength(2);expect(rows.every(r=>r.status==='written'&&r.commit_sha)).toBe(true);
    expect((await notes.review(ownerA))?.changes).toEqual([]);
  });
});
