import { createHash } from 'node:crypto';
import { afterAll,beforeAll,expect,it } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { adapter,migrate,seed,ownerA } from './helpers/database.js';
import { asUser } from '../src/providers/database.js';
import { GitHubHttp } from '../src/notes/github.js';
import { NotesService,formatHits,keywordGroups,maxReplyChars,type NoteSearch } from '../src/notes/service.js';
import type { AssistantContext } from '../src/assistant/contracts.js';

// Synthetic vault shaped like «Europa/»: main note, tickets, one folder per city, archived notes. No real data.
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
let db:PGlite;let notes:NotesService;let ctx:AssistantContext;
const find=(q:string)=>asUser(adapter(db),ownerA,c=>notes.find(c,ctx,q));
const paths=(s:NoteSearch)=>s.results.map(r=>r.path);
beforeAll(async()=>{
  db=new PGlite();await migrate(db);await seed(db);
  const row=(await db.query<{id:string;identity_id:string}>('INSERT INTO nexo.conversations(owner_id,identity_id) SELECT owner_id,id FROM nexo.channel_identities WHERE owner_id=$1 RETURNING id,identity_id',[ownerA])).rows[0]!;
  ctx={userId:ownerA,conversationId:row.id,identityId:row.identity_id};
  files=new Map([
    ['Europa/00 Viaje.md','---\ntipo: viaje\n---\n# Viaje\nCiudades: Lisboa, Madrid y Roma. Ver [[01 Pasajes]].\n'],
    ['Europa/01 Pasajes.md','# Pasajes\nResumen de pasajes del viaje.\n'],
    ['Europa/Pasajes/Vuelo ida.md','# Vuelo ida\nVuelo TAP Buenos Aires a Lisboa.\n'],
    ['Europa/Pasajes/Vuelo vuelta.md','# Vuelo vuelta\nVuelo Roma a Buenos Aires.\n'],
    ['Europa/Pasajes/Vuelo interno.md','# Interno\nVuelo Madrid a Roma, ciudad de paso.\n'],
    ['Europa/Pasajes/Bus.md','# Bus\nFlixBus de Lisboa a Madrid.\n'],
    ['Europa/Paises/Lisboa/Lisboa.md','# Lisboa\nCiudad. Hostel Sol: https://hostel-sol.example/reservas\n'],
    ['Europa/Paises/Madrid/Madrid.md','# Madrid\nCiudad. Hostel Plaza: https://hostel-plaza.example/reservas\n'],
    ['Europa/Paises/Roma/Roma.md','# Roma\nCiudad. Hostel sin reserva todavia.\n'],
    ['Europa/Paises/Lisboa/Itinerario.md','# Itinerario\nDia 1 en la ciudad.\n'],
    ['Europa/Viejo/Vuelo cancelado.md','---\nestado: archivado\n---\n# Vuelo cancelado\nVuelo viejo que ya no sirve.\n'],
    ['Europa/Viejo/Hostel viejo.md','---\nestado: archivado\n---\n# Hostel viejo\nHostel https://viejo.example\n'],
    ['Personal/Fechas 2023.md','Año 2023\n'],
  ]);
  notes=new NotesService(adapter(db),{encryptionKey:Buffer.alloc(32,7).toString('base64')},new GitHubHttp(fetcher,async()=>{}));
  await notes.connect(ownerA,{repo:'user/vault',branch:'main',root:'',token:'github_pat_fake_token_for_tests_only'});
});
afterAll(async()=>{await db.close();});

it('singular and plural find each other; numbers stay whole',async()=>{
  expect(keywordGroups('vuelos')).toEqual([['vuelos','vuelo']]);
  expect(keywordGroups('ciudades')[0]).toContain('ciudad');
  expect(keywordGroups('hostels')[0]).toContain('hostel');
  expect(keywordGroups('3')).toEqual([['3']]);
  expect(paths(await find('3'))).toEqual([]);
  expect(paths(await find('hostel')).some(p=>p.endsWith('/Lisboa'))).toBe(true);
  expect(paths(await find('2023'))).toEqual(['Personal/Fechas 2023']);
});
it('«ciudades viaje» puts the main note first',async()=>{
  const found=await find('ciudades viaje');
  expect(found.results[0]!.path).toBe('Europa/00 Viaje');
});
it('«vuelos» returns every flight note and leaves archived ones out',async()=>{
  const found=await find('vuelos');
  expect(paths(found).sort()).toEqual(['Europa/Pasajes/Vuelo ida','Europa/Pasajes/Vuelo interno','Europa/Pasajes/Vuelo vuelta']);
  expect(found.total).toBe(3);expect(found.omitted).toBe(0);
});
it('archived notes come back, last, only when the request says so',async()=>{
  const found=await find('vuelos viejos');
  expect(paths(found).at(-1)).toBe('Europa/Viejo/Vuelo cancelado');
  expect(paths(found)).toHaveLength(4);
  expect(paths(await find('archivadas')).sort()).toEqual(['Europa/Viejo/Hostel viejo','Europa/Viejo/Vuelo cancelado']);
});
it('«links hostels» returns the city notes that have a URL',async()=>{
  const found=await find('links hostels');
  expect(paths(found).sort()).toEqual(['Europa/Paises/Lisboa/Lisboa','Europa/Paises/Madrid/Madrid']);
  expect(found.partial).toBe(false);
});
it('ties go to the main note, then the shallower path, then more occurrences',async()=>{
  files.set('Europa/Paises/Lisboa/Extra.md','Lisboa Lisboa Lisboa Lisboa\n');
  files.set('Europa/Zeta.md','Lisboa una vez\n');
  files.set('Europa/Alfa/Beta/Gamma.md','Lisboa\n');
  const order=paths(await find('lisboa'));
  expect(order.slice(0,2)).toEqual(['Europa/00 Viaje','Europa/Paises/Lisboa/Lisboa']);
  expect(order.indexOf('Europa/Zeta')).toBeLessThan(order.indexOf('Europa/Alfa/Beta/Gamma'));
  expect(order.indexOf('Europa/Paises/Lisboa/Extra')).toBeLessThan(order.indexOf('Europa/Paises/Lisboa/Itinerario'));
  files.delete('Europa/Paises/Lisboa/Extra.md');files.delete('Europa/Zeta.md');files.delete('Europa/Alfa/Beta/Gamma.md');
});
it('caps at 20 complete matches and reports the rest; formatHits keeps whole lines under 3500 chars',async()=>{
  for(let i=0;i<30;i++)files.set(`Masa/Nota ${String(i).padStart(2,'0')}.md`,`tema comun ${'x'.repeat(10)}\n`);
  const found=await find('tema comun');
  expect(found.results).toHaveLength(20);expect(found.total).toBe(30);expect(found.omitted).toBe(10);
  expect(formatHits(found)).toContain('…y 10 más');
  const big:NoteSearch={results:Array.from({length:20},(_,i)=>({path:`Carpeta/Nota ${i}`,snippet:'y'.repeat(300),excerpt:''})),partial:false,total:25,omitted:5};
  const text=formatHits(big);
  expect(text.length).toBeLessThanOrEqual(maxReplyChars);
  const shown=text.split('\n').filter(l=>l.startsWith('- ')).length;
  expect(shown).toBeLessThan(20);expect(text).toContain(`…y ${5+20-shown} más`);
  for(const l of text.split('\n').filter(l=>l.startsWith('- ')))expect(l.endsWith('»')).toBe(true);
  for(const key of [...files.keys()].filter(k=>k.startsWith('Masa/')))files.delete(key);
});
it('flags a vault with more than 400 candidates',async()=>{
  for(let i=0;i<405;i++)files.set(`Relleno/N${i}.md`,`relleno ${i}\n`);
  expect((await find('relleno')).candidatesCut).toBe(true);
  for(const key of [...files.keys()].filter(k=>k.startsWith('Relleno/')))files.delete(key);
  expect((await find('vuelos')).candidatesCut).toBe(false);
});
