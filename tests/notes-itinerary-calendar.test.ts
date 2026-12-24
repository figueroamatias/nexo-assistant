import { createHash } from 'node:crypto';
import { afterAll,beforeAll,beforeEach,describe,expect,it } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { adapter,migrate,seed,ownerA } from './helpers/database.js';
import { asUser } from '../src/providers/database.js';
import { GitHubHttp } from '../src/notes/github.js';
import { NotesService } from '../src/notes/service.js';
import { chunkEvents,cityZone,eventFields,timedEvents } from '../src/notes/itinerary.js';
import { CalendarOAuth,calendarScope } from '../src/calendar/oauth.js';
import { CalendarService } from '../src/calendar/service.js';
import { GoogleHttp } from '../src/calendar/http.js';
import { ConversationEngine } from '../src/assistant/conversation.js';
import { HybridMemory } from '../src/assistant/memory.js';
import { ScriptedInterpreter } from './helpers/scripted-llm.js';
import { createGitData,type GitDataHooks } from './helpers/fake-git-data.js';
import type { AssistantContext,Interpretation } from '../src/assistant/contracts.js';

// Synthetic repository only: no real names, IDs or tokens. Folders exist because files live in them, as in Git.
const sha1=(s:string)=>createHash('sha1').update(s).digest('hex');
let files:Map<string,string>;let commits:Array<{sha:string;files:Array<{filename:string;status:string}>}>;
let calls:Array<{method:string;path:string}>;let counter=0;let hooks:GitDataHooks;
const head=()=>commits.at(-1)!.sha;
const folders=()=>new Set([...files.keys()].flatMap(p=>p.split('/').slice(0,-1).map((_,i,a)=>a.slice(0,i+1).join('/'))));
const json=(body:unknown,status=200)=>new Response(JSON.stringify(body),{status,headers:{'content-type':'application/json'}});
const gitData=createGitData(()=>({files,commits}),()=>hooks);
const githubFetch:typeof fetch=async(input,init={})=>{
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
  if(rest.startsWith('/contents/')&&method==='GET') {
    const text=files.get(rest.slice('/contents/'.length));
    return text===undefined?json({},404):json({type:'file',sha:sha1(text),content:Buffer.from(text).toString('base64'),encoding:'base64'});
  }
  if(rest.startsWith('/contents/')&&method==='PUT') {
    const file=rest.slice('/contents/'.length);
    const body=JSON.parse(String(init.body)) as {content:string;sha?:string;branch:string};
    if(files.has(file)&&!body.sha)return json({},422);
    if(files.has(file)&&body.sha!==sha1(files.get(file)!))return json({},409);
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


type Ev=Record<string,any>;  // eslint-disable-line @typescript-eslint/no-explicit-any
const copts={clientId:'test-client',clientSecret:'fake-client-secret',redirectUri:'http://localhost:3000/oauth/calendar/callback',encryptionKey:Buffer.alloc(32,7).toString('base64')};
let primary:Map<string,Ev>;let gcalls:Array<{method:string;cal:string}>;
const googleFetch:typeof fetch=async(input,init={})=>{
  const url=new URL(String(input));
  if(url.hostname==='oauth2.googleapis.com')return json({access_token:'fake-access-A',refresh_token:'fake-refresh-A',token_type:'Bearer',expires_in:3600,scope:calendarScope});
  const m=/^\/calendar\/v3\/calendars\/([^/]+)\/events(?:\/(.+))?$/.exec(url.pathname)!;
  const cal=decodeURIComponent(m[1]!),id=m[2]?decodeURIComponent(m[2]):undefined,method=init.method??'GET';
  gcalls.push({method,cal});
  if(cal!=='primary')return json({},404);
  const body=init.body?JSON.parse(String(init.body)) as Ev:undefined;
  if(method==='POST'){if(primary.has(body!.id))return json({},409);const e={...body,etag:`"e-${body!.id}"`,status:'confirmed'};primary.set(body!.id,e);return json(e);}
  if(method==='GET'&&id){const e=primary.get(id);return e?json(e):json({},404);}
  if(method==='GET')return json({items:[...primary.values()]});
  return json({},400);
};
const fetcher:typeof fetch=(input,init)=>String(input).includes('api.github.com')?githubFetch(input,init):googleFetch(input,init);
const posts=()=>gcalls.filter(c=>c.method==='POST');

let db:PGlite;let notes:NotesService;let ctx:AssistantContext;let next:Interpretation;let seq=0;let llm:ScriptedInterpreter;
const token='github_pat_fake_token_for_tests_only';
const key=Buffer.alloc(32,7).toString('base64');
const clock=()=>new Date('2026-12-22T15:00:00Z');
let calendar:CalendarService;
const engine=()=>new ConversationEngine(adapter(db),llm,calendar,{notes,memory:new HybridMemory(),llmBudgetTokens:100,now:clock});
const say=(text:string)=>engine().respond(ctx,{id:`m-${seq++}`,text,kind:'text',receivedAt:new Date()});
const pendingTypes=async()=>(await asUser(adapter(db),ownerA,c=>c.query(`SELECT draft->>'type' AS t FROM nexo.assistant_operations WHERE status='pending'`))).rows.map(r=>String(r.t));
beforeAll(async()=>{
  db=new PGlite();await migrate(db);await seed(db);
  await db.exec(`INSERT INTO nexo.usage_budgets(owner_id,metric,unit,limit_amount) SELECT owner_id,'llm_tokens','tokens',100000 FROM (VALUES(NULL::uuid),('${ownerA}'::uuid)) owners(owner_id)`);
  const row=(await db.query<{owner_id:string;id:string;identity_id:string}>('INSERT INTO nexo.conversations(owner_id,identity_id) SELECT owner_id,id FROM nexo.channel_identities WHERE owner_id=$1 RETURNING owner_id,id,identity_id',[ownerA])).rows[0]!;
  ctx={userId:ownerA,conversationId:row.id,identityId:row.identity_id};
});
beforeEach(async()=>{
  files=new Map([['Europa/Paises/Berlin/Berlin.md','# Berlín\n'],['Europa/Paises/Narnia/Narnia.md','# Narnia\n'],['.obsidian/app.json','{}']]);
  commits=[{sha:sha1('root'),files:[]}];counter=0;hooks={};calls=[];primary=new Map();gcalls=[];
  llm=new ScriptedInterpreter([],()=>next);
  await db.exec(`RESET ROLE; DELETE FROM nexo.notes_changes; DELETE FROM nexo.notes_write_attempts; DELETE FROM nexo.notes_connections; DELETE FROM nexo.calendar_events; DELETE FROM nexo.calendar_connections; DELETE FROM nexo.assistant_memories; DELETE FROM nexo.assistant_operations; DELETE FROM nexo.assistant_turns; DELETE FROM nexo.usage_reservations; UPDATE nexo.usage_budgets SET allocated_amount=0; UPDATE nexo.assistant_settings SET timezone='America/Argentina/Cordoba'; SET ROLE nexo_runtime`);
  notes=new NotesService(adapter(db),{encryptionKey:key,now:clock},new GitHubHttp(githubFetch,async()=>{}));
  await notes.connect(ownerA,{repo:'user/vault',branch:'main',root:'',token});calls=[];
  const oauth=new CalendarOAuth(adapter(db),copts,new GoogleHttp(fetcher,async()=>{}));
  calendar=new CalendarService(oauth,[],[],clock);
  await asUser(adapter(db),ownerA,c=>c.query('INSERT INTO nexo.calendar_connections(owner_id,credentials,expires_at) VALUES($1,$2,$3)',[ownerA,oauth.cipher.encrypt(ownerA,{access:'fake-access-A',refresh:'fake-refresh-A'}),new Date(Date.now()+3600000)]));
});
afterAll(async()=>{await db.close();});

type Day={fecha:string;titulo?:string;items:Array<{hora?:string;fin?:string;texto:string}>};
const itin=(ciudad:string,dias:Day[]):Interpretation=>({kind:'itinerario',ciudad,dias});
const berlin=():Interpretation=>itin('Berlín',[
  {fecha:'2027-01-04',titulo:'Museos',items:[{hora:'10:00',texto:'Museo de Pérgamo'},{hora:'13:00',fin:'14:30',texto:'Almuerzo en el centro'}]},
  {fecha:'2027-01-05',items:[{hora:'09:00',texto:'Paseo en bici'},{texto:'Cena libre'}]}]);
const manyDays=(n:number):Day[]=>Array.from({length:n},(_,i)=>({fecha:`2027-01-${String(10+i).padStart(2,'0')}`,items:[{hora:'09:00',texto:`Actividad ${i+1}a`},{hora:'15:00',texto:`Actividad ${i+1}b`}]}));
const saveBerlin=async()=>{next=berlin();await say('Itinerario de Berlín: …');return say('sí');};
const eventsOf=()=>[...primary.values()];

describe('pure parts',()=>{
  it('knows the zone of the usual cities and nothing invented',()=>{
    expect(cityZone('Berlín')).toBe('Europe/Berlin');expect(cityZone('LISBOA')).toBe('Europe/Lisbon');expect(cityZone('Londres')).toBe('Europe/London');
    expect(cityZone('Ámsterdam')).toBe('Europe/Amsterdam');expect(cityZone('Narnia')).toBeUndefined();
  });
  it('10:00 in Berlin on 04/01 is 10:00 CET (06:00 in Córdoba), and the end defaults to one hour',()=>{
    const f=eventFields({fecha:'2027-01-04',hora:'10:00',texto:'Museo'},'Europe/Berlin','Itinerario.md');
    expect(f.start).toBe('2027-01-04T09:00:00.000Z');expect(f.end).toBe('2027-01-04T10:00:00.000Z');
    expect(new Intl.DateTimeFormat('es-AR',{timeZone:'America/Argentina/Cordoba',hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).format(new Date(f.start!))).toBe('06:00');
    expect(eventFields({fecha:'2027-01-04',hora:'10:00',fin:'09:00',texto:'x'},'Europe/Berlin','n').end).toBe('2027-01-04T10:00:00.000Z');
    expect(eventFields({fecha:'2027-01-04',hora:'10:00',fin:'11:30',texto:'x'},'Europe/London','n').end).toBe('2027-01-04T11:30:00.000Z');
  });
  it('splits by whole days up to 15 and never leaves a part of one event unless it is the last',()=>{
    const ev=(d:string,n:number)=>Array.from({length:n},(_,i)=>({fecha:d,hora:`${String(8+i).padStart(2,'0')}:00`,texto:`e${i}`}));
    const a=chunkEvents([...ev('2027-01-01',10),...ev('2027-01-02',10)],15);expect(a.part).toHaveLength(10);expect(a.rest).toHaveLength(10);
    const b=chunkEvents([...ev('2027-01-01',1),...ev('2027-01-02',15)],15);expect(b.part).toHaveLength(15);expect(b.rest).toHaveLength(1);
    expect(chunkEvents(ev('2027-01-01',3),15).rest).toHaveLength(0);
    expect(timedEvents([{fecha:'2027-01-01',items:[{texto:'libre'},{hora:'10:00',texto:'x'}]}])).toHaveLength(1);
  });
});

describe('offering the itinerary in Calendar',()=>{
  it('offers only after the note is saved, with the count; creates nothing before the second yes',async()=>{
    next=berlin();
    const preview=await say('Itinerario de Berlín: …');
    expect(preview).not.toContain('Calendar');expect(await pendingTypes()).toEqual(['notes.itinerary']);
    const done=await say('sí');
    expect(done).toContain('Creé el itinerario');expect(done).toContain('Tiene 3 actividades con hora. ¿Las agendo en Calendar');
    expect(await pendingTypes()).toEqual(['itinerary.offer']);expect(gcalls).toHaveLength(0);
    const calPreview=await say('sí');
    expect(calPreview).toContain('crear 3 eventos');expect(calPreview).toContain('04/01/2027, 10:00 a 11:00 (hora local, Europe/Berlin)');
    expect(calPreview).toContain('04/01/2027, 13:00 a 14:30');expect(calPreview).toContain('Principal');expect(calPreview).not.toContain('Cena libre');
    expect(calPreview).not.toContain('Itinerario - Berlin.md');expect(calPreview.length).toBeLessThanOrEqual(3500);
    expect(await pendingTypes()).toEqual(['calendar.create_many']);expect(posts()).toHaveLength(0);expect(gcalls.filter(c=>c.method!=='GET')).toHaveLength(0);
    const created=await say('sí');
    expect(created).toContain('Creé los 3 eventos');expect(posts()).toHaveLength(3);
    const first=eventsOf().find(e=>e.summary==='Museo de Pérgamo')!;
    expect(first.start).toEqual({dateTime:'2027-01-04T09:00:00.000Z',timeZone:'Europe/Berlin'});
    expect(first.description).toContain('Europa/Paises/Berlin/Itinerario - Berlin.md');
    expect(new Set(eventsOf().map(e=>e.id)).size).toBe(3);
  });
  it('«no» to the offer creates nothing, and the same for a different message',async()=>{
    await saveBerlin();
    expect(await say('no')).toContain('no agendo nada');expect(await pendingTypes()).toEqual([]);expect(gcalls).toHaveLength(0);
    expect(await say('sí')).toContain('No tengo nada pendiente');
    await db.exec('RESET ROLE; DELETE FROM nexo.assistant_operations; SET ROLE nexo_runtime');
    next=itin('Berlín',[{fecha:'2027-01-06',items:[{hora:'11:00',texto:'Zoo'}]}]);await say('Itinerario de Berlín 06/01');await say('sí');
    expect(await pendingTypes()).toEqual(['itinerary.offer']);
    next={kind:'reply',text:'Hola'};await say('qué hora es en Madrid');
    expect(await pendingTypes()).toEqual([]);expect(gcalls).toHaveLength(0);
  });
  it('no offer when there is no timed activity or when the note is not saved',async()=>{
    next=itin('Berlín',[{fecha:'2027-01-04',items:[{texto:'Paseo libre'}]}]);await say('Itinerario de Berlín 04/01');
    const done=await say('sí');expect(done).toContain('Creé el itinerario');expect(done).not.toContain('Calendar');expect(await pendingTypes()).toEqual([]);
    next=berlin();await say('Itinerario de Berlín …');await say('cancelar');expect(await pendingTypes()).toEqual([]);
    expect(await say('sí')).toContain('No tengo nada pendiente');
  });
  it('a city with no known zone saves the note, says so and offers nothing',async()=>{
    next=itin('Narnia',[{fecha:'2027-01-04',items:[{hora:'10:00',texto:'Té'}]}]);await say('Itinerario de Narnia');
    const done=await say('sí');expect(done).toContain('Creé el itinerario');expect(done).toContain('no conozco la zona horaria de Narnia');
    expect(await pendingTypes()).toEqual([]);expect(gcalls).toHaveLength(0);
  });
  it('a repeated delivery of the offer «sí» or of the final «sí» does not duplicate events',async()=>{
    await saveBerlin();
    const m={id:'offer-yes',text:'sí',kind:'text' as const,receivedAt:new Date()};
    const r1=await engine().respond(ctx,m);const r2=await engine().respond(ctx,m);expect(r2).toBe(r1);
    const final={id:'final-yes',text:'sí',kind:'text' as const,receivedAt:new Date()};
    const c1=await engine().respond(ctx,final);const c2=await engine().respond(ctx,final);
    expect(c2).toBe(c1);expect(posts()).toHaveLength(3);expect(await say('sí')).toContain('No tengo nada pendiente');expect(posts()).toHaveLength(3);
  });
  it('a failure on one event is reported as in T-051 and the others are created',async()=>{
    await saveBerlin();await say('sí');
    const real=googleFetch;let n=0;
    const failing:typeof fetch=async(input,init)=>{if(init?.method==='POST'&&++n===2)return json({error:{message:'bad'}},400);return real(input,init);};
    const oauth=new CalendarOAuth(adapter(db),copts,new GoogleHttp(failing,async()=>{}));
    calendar=new CalendarService(oauth,[],[],clock);
    const out=await say('sí');expect(out).toContain('Creé 2 de 3 eventos');expect(out).toContain('No creé:');expect(primary.size).toBe(2);
  });
  it('more than 15 activities are offered and created in parts of up to 15, by days',async()=>{
    next=itin('Berlín',manyDays(10));await say('Itinerario de Berlín largo');
    const done=await say('sí');expect(done).toContain('Tiene 20 actividades con hora');expect(done).toContain('en partes');
    const p1=await say('sí');expect(p1).toContain('crear 14 eventos');expect(p1).toContain('Actividad 7b');expect(p1).not.toContain('Actividad 8a');expect(p1.length).toBeLessThanOrEqual(3500);
    expect(posts()).toHaveLength(0);
    const c1=await say('sí');expect(c1).toContain('Creé los 14 eventos');expect(c1).toContain('Quedan 6 actividades con hora');expect(primary.size).toBe(14);
    const p2=await say('sí');expect(p2).toContain('crear 6 eventos');expect(p2).toContain('Actividad 8a');
    const c2=await say('sí');expect(c2).toContain('Creé los 6 eventos');expect(primary.size).toBe(20);expect(await pendingTypes()).toEqual([]);
  });
  it('a single timed activity becomes one ordinary event proposal',async()=>{
    next=itin('Berlín',[{fecha:'2027-01-06',items:[{hora:'11:00',texto:'Zoo'}]}]);await say('Itinerario de Berlín 06/01');
    expect(await say('sí')).toContain('Tiene 1 actividad con hora');
    const p=await say('sí');expect(p).toContain('Zoo');expect(await pendingTypes()).toEqual(['calendar.create']);expect(posts()).toHaveLength(0);
    expect(await say('sí')).toContain('Zoo');expect(primary.size).toBe(1);
  });
});
