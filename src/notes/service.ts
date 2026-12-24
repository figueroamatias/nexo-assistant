import { z } from 'zod';
import type { ActionDraft,AssistantContext,NotesQuery } from '../assistant/contracts.js';
import { asUser,type Database,type Queryable } from '../providers/database.js';
import { TokenCipher } from '../calendar/oauth.js';
import { normalize } from '../assistant/memory-items.js';
import { buildItinerary,frontValue,itineraryFileName,parseDays,planMerge,sameName,validDay,ddmm,ddmmyyyy } from './itinerary.js';
import { encodePath,GitHubHttp,joinPath,noteFileName,NotesError,vaultPath } from './github.js';

const sha=z.string().regex(/^[a-f0-9]{40}$/);
const repoSchema=z.object({full_name:z.string(),private:z.boolean(),archived:z.boolean().optional(),permissions:z.object({push:z.boolean().optional()}).optional()});
const branchSchema=z.object({commit:z.object({sha})});
const treeSchema=z.object({truncated:z.boolean().optional(),tree:z.array(z.object({path:z.string(),type:z.string(),sha:z.string(),size:z.number().optional()}))});
const blobSchema=z.object({content:z.string(),encoding:z.literal('base64')});
const fileSchema=z.object({type:z.literal('file'),sha,content:z.string(),encoding:z.literal('base64')});
const shaOnly=z.object({sha});
const commitTreeSchema=z.object({tree:z.object({sha})});
const writeSchema=z.object({commit:z.object({sha})});
const compareSchema=z.object({status:z.string(),total_commits:z.number().int().nonnegative(),commits:z.array(z.object({sha})).default([])});
const commitSchema=z.object({files:z.array(z.object({filename:z.string(),status:z.string(),previous_filename:z.string().optional()})).default([])});

export interface NotesConnection {owner:string;repo:string;branch:string;root:string;token:string;generation:string;lastCommit:string|null}
export interface NoteChange {path:string;change:'added'|'modified'|'removed'|'renamed'}
/** partial: more commits (or files) remain, so the cursor stops at the last fully processed commit. rewritten: history was force-pushed. */
export interface NoteSync {changes:NoteChange[];partial:boolean;rewritten:boolean}
const syncBatch=30;
/** Resolves a nickname for a folder (T-042 memory): the folder text in, the nickname and its target out. */
export type AliasResolver=(text:string)=>Promise<{alias:string;name:string}|undefined>;
/** Plan B for GitHub tokens without Git Data access: `atomic:false` writes one commit per file through the Contents API. */
export interface NotesOptions {encryptionKey:string;forbiddenRepos?:string[];atomic?:boolean;now?:()=>Date}
export const maxNewLevels=3,maxDepth=6;
/** `<Carpeta>/<Carpeta>.md`: the index note that makes a new folder exist in GitHub. */
export const indexPath=(folder:string)=>`${folder}/${folder.split('/').at(-1)}.md`;
export function indexNote(folder:string,date:string):string {
  return `---\ntipo: indice\n---\n# ${folder.split('/').at(-1)}\n\nCarpeta creada por Nexo el ${date}.\n`;
}
const fold=(s:string)=>s.normalize('NFD').replace(/\p{M}/gu,'').toLocaleLowerCase('es');
/** Folded text plus, for each folded unit, its index in the NFC original, so snippets never shift. */
function foldMapped(text:string):{folded:string;index:number[];source:string} {
  const source=text.normalize('NFC');let folded='';const index:number[]=[];
  for(let i=0;i<source.length;) {
    const ch=String.fromCodePoint(source.codePointAt(i)!);const f=fold(ch);
    folded+=f;for(let k=0;k<f.length;k++)index.push(i);i+=ch.length;
  }
  return {folded,index,source};
}
export interface NoteHit {path:string;snippet:string;excerpt:string;/** Whole note (frontmatter + body) when ≤ noteTextChars, else a window around the first match; only from `find`. */text?:string;truncated?:boolean;datedLines?:string[];datedContext?:Array<string|undefined>;omittedLines?:number}
/** total: notes that matched; omitted: matched notes not returned (cap); candidatesCut: the vault has more than the 400 notes that were read. */
export interface NoteSearch {results:NoteHit[];partial:boolean;total?:number;omitted?:number;candidatesCut?:boolean}
export const maxCandidates=400,capComplete=20,capPartial=10,maxReplyChars=3500,noteTextChars=6000;
/** Preserve complete dated lines. Omitted overlong/excess lines are counted, never silently clipped into a new fact. */
/** Words that say what a dated line is about; a line without them borrows the nearest line above it (literal). */
const kindWords=/(?:^|[^\p{L}])(?:final(?:es)?|parcial(?:es)?|examen(?:es)?|recuperatorio|coloquio|entrega|tp|trabajo practico|defensa|turno|clase|reunion|vencimiento)(?=$|[^\p{L}])/u;
const plainLine=(s:string)=>s.replace(/^#{1,6}\s+|^[-*+]\s+|^\d+[.)]\s+/,'').replace(/\*\*|__/g,'').trim();
const maxDayItems=400,maxDayItemChars=24000;
/** «## Domingo 27/12/2026: …» or «## Domingo 27/12: …» (the year comes from the note's `inicio`, December to January moves it ahead) as YYYY-MM-DD. */
function headingDate(line:string,inicio:string|undefined):string|undefined {
  const m=/^#{2,6}[ \t]+(?:\p{L}+[ \t]+)?(\d{1,2})\/(\d{1,2})(?:\/(\d{4}))?(?![\d/])/u.exec(line);if(!m)return undefined;
  const mm=m[2]!.padStart(2,'0'),dd=m[1]!.padStart(2,'0');let year=m[3];
  if(!year){
    if(!inicio||!validDay(inicio))return undefined;
    year=String(Number(inicio.slice(0,4))+(Number(mm)<Number(inicio.slice(5,7))?1:0));
  }
  const date=`${year}-${mm}-${dd}`;return validDay(date)?date:undefined;
}
export function datedEvidence(text:string):{lines:string[];context:Array<string|undefined>;omitted:number} {
  const dated=/\b\d{4}-\d{1,2}-\d{1,2}\b|\b\d{1,2}[/-]\d{1,2}(?:[/-]\d{2,4})?\b|\b\d{1,2}\s+de\s+(?:enero|febrero|marzo|abril|mayo|junio|julio|agosto|septiembre|octubre|noviembre|diciembre)\b/i;
  const lines:string[]=[],context:Array<string|undefined>=[];let size=0,omitted=0;
  const all=text.split(/\r?\n/).map(s=>s.trim());
  // T-056: a dated heading dates the list items under it (until the next heading). Own, larger budget, so a long trip is not cut by the 20-line cap.
  const inicio=frontValue(splitFrontmatter(text).frontmatter,'inicio');
  let day:string|undefined,itemLines=0,itemSize=0,fence=false;
  all.forEach((line,i)=>{
    if(/^(```|~~~)/.test(line)){fence=!fence;return;}
    let heading=false;
    if(!fence&&/^#{1,6}\s/.test(line)){day=headingDate(line,inicio);heading=day!==undefined;}
    else if(!fence&&day&&/^(?:[-*+]|\d+[.)])\s+\S/.test(all[i]!)) {
      const quote=`${ddmmyyyy(day)} · ${line}`;
      if(itemLines>=maxDayItems||itemSize+quote.length>maxDayItemChars){omitted++;return;}
      lines.push(quote);context.push(undefined);itemLines++;itemSize+=quote.length;return;
    }
    if(!dated.test(line))return;
    if(lines.length-itemLines>=20||size+line.length>1800){omitted++;return;}
    let about:string|undefined;
    if(!heading&&!kindWords.test(fold(line))) {
      // Up to 5 lines back: the closest non-empty line without its own date (for example a heading «## Final de Física»).
      for(let j=i-1;j>=0&&j>=i-5;j--){const prev=plainLine(all[j]!);if(!prev||prev==='---')continue;if(dated.test(prev))break;about=prev.slice(0,160);break;}
    }
    lines.push(line);context.push(about);size+=line.length+(about?.length??0);
  });
  return {lines,context,omitted};
}
/** Paths are shown without ".md": WhatsApp turns «Nota.md» into a web link. */
export const shownPath=(path:string)=>path.replace(/\.md$/i,'');
export const notePath=(value:string)=>vaultPath(/\.md$/i.test(value.trim())?value:`${value.trim()}.md`,'note');
const stopwords=new Set(['a','al','como','con','cual','cuales','cuando','de','del','decime','dime','donde','el','en','es','esa','ese','eso','esta','este','fijate','hay','la','las','lo','los','me','mi','mis','nota','notas','o','para','por','que','quiero','se','son','sobre','su','sus','te','tengo','tiene','tu','un','una','unas','unos','y','busca','buscame','buscar','busque']);
const dateRe=/\d{4}-\d{1,2}-\d{1,2}|\d{1,2}[/-]\d{1,2}[/-]\d{4}/g;
/** Each group is a list of alternatives; a group matches when any alternative appears. */
export function keywordGroups(q:string):string[][] {
  const groups=(q.match(dateRe)??[]).map(d=>dateVariants(d).map(fold));
  const words=fold(q.replace(dateRe,' ')).split(/[^\p{L}\p{N}]+/u).filter(t=>t&&!stopwords.has(t)&&!archiveWords.has(t)&&(t.length>1||/\d/.test(t)));
  for(const word of new Set(words))groups.push(wordForms(word));
  return groups.length||wantsArchived(q)?groups:[[fold(q)]];
}
/** «viejo/archivado» in the request lets archived notes (frontmatter `estado: archivado`) in, at the end. */
const archiveWords=new Set(['viejo','vieja','viejos','viejas','archivado','archivada','archivados','archivadas']);
export const wantsArchived=(q:string)=>fold(q).split(/[^\p{L}\p{N}]+/u).some(t=>archiveWords.has(t));
export const isArchived=(text:string)=>/^estado:\s*["']?archivad[oa]["']?\s*$/mi.test(splitFrontmatter(text).frontmatter);
const urlWords=new Set(['link','links','enlace','enlaces']);
/** The word, its singular (final «s»/«es» of words with 4+ letters) and, for link words, the URL marker. Numbers stay as they are. */
function wordForms(word:string):string[] {
  if(/\d/.test(word)||word.length<4)return [word];
  const forms=new Set([word]);
  if(word.endsWith('s')&&word.length>=4)forms.add(word.slice(0,-1));
  if(word.endsWith('es')&&word.length-2>=4)forms.add(word.slice(0,-2));
  if([...forms].some(f=>urlWords.has(f))){forms.add('https://');forms.add('http://');}
  return [...forms];
}
/** Numbers match whole (3 never matches 2023); words match as a prefix or inside a word. */
const depth=(path:string)=>path.split('/').length;
/** `<Carpeta>/<Carpeta>.md` or a note whose name starts with «00 ». */
function isMainNote(path:string):boolean {
  const parts=shownPath(path).split('/');const name=fold(parts.at(-1)!);
  return name.startsWith('00 ')||(parts.length>1&&name===fold(parts.at(-2)!));
}
function countToken(haystack:string,token:string):number {
  if(/^\d+$/.test(token))return findToken(haystack,token)>=0?1:0;
  let n=0;for(let at=haystack.indexOf(token);at>=0&&n<50;at=haystack.indexOf(token,at+token.length))n++;
  return n;
}
function findToken(haystack:string,token:string):number {
  if(!/^\d+$/.test(token))return haystack.indexOf(token);
  const match=new RegExp(`(?<!\\d)${token}(?!\\d)`).exec(haystack);return match?match.index:-1;
}
export function formatHits(search:NoteSearch):string {
  if(!search.results.length)return 'No encontré notas con esas palabras.';
  const lines=search.results.map(h=>`- ${h.path}${h.snippet?`: «${h.snippet}»`:''}`);
  const head=search.partial?'No encontré una nota con todas esas palabras. Lo más parecido:':'Encontré:';
  const tail=(shown:number)=>{
    const missing=(search.omitted??0)+(search.results.length-shown);
    return missing>0?`\n…y ${missing} más que no entran acá${search.candidatesCut?' (el vault tiene más notas de las que reviso)':''}.`:search.candidatesCut?'\n(Revisé solo parte del vault: pueden faltar notas.)':'';
  };
  // Whole lines only: a WhatsApp message holds 4096 characters, and a cut line would read as a different fact.
  let shown=lines.length;
  while(shown>1&&`${head}\n${lines.slice(0,shown).join('\n')}${tail(shown)}`.length>maxReplyChars)shown--;
  return `${head}\n${lines.slice(0,shown).join('\n')}${tail(shown)}`;
}
const decode=(b64:string)=>Buffer.from(b64.replace(/\n/g,''),'base64').toString('utf8');
const hidden=(path:string)=>path.split('/').some(s=>s.startsWith('.'));
const changeKind=(status:string):NoteChange['change']=>status==='added'?'added':status==='removed'?'removed':status==='renamed'?'renamed':'modified';
const changeLabel:Record<NoteChange['change'],string>={added:'nueva',modified:'modificada',removed:'eliminada',renamed:'renombrada'};
/** «20/11/2026», «2026-11-20» and «20-11-2026» find each other. */
function dateVariants(q:string):string[] {
  const iso=/^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(q),local=/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/.exec(q);
  const parts:[string,string,string]|undefined=iso?[iso[1]!,iso[2]!,iso[3]!]:local?[local[3]!,local[2]!,local[1]!]:undefined;
  if(!parts)return [q];
  const [y,m,d]=parts,mm=m.padStart(2,'0'),dd=d.padStart(2,'0');
  return [...new Set([q,`${y}-${mm}-${dd}`,`${dd}/${mm}/${y}`,`${Number(d)}/${Number(m)}/${y}`,`${dd}-${mm}-${y}`])];
}
/** Splits YAML frontmatter so edits never rewrite it. */
export function splitFrontmatter(text:string):{frontmatter:string;body:string} {
  const match=/^---\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/.exec(text);
  return match?{frontmatter:match[0],body:text.slice(match[0].length)}:{frontmatter:'',body:text};
}
export function applyEdit(current:string,body:string,mode:'agregar'|'reemplazar'):string {
  const newline=current.includes('\r\n')?'\r\n':'\n';
  const addition=body.replace(/\r?\n/g,newline);
  if(mode==='reemplazar')return splitFrontmatter(current).frontmatter+addition+newline;
  const trimmed=current.replace(/\s+$/,'');
  return (trimmed?trimmed+newline+newline:'')+addition+newline;
}

export class NotesService {
  readonly cipher:TokenCipher;
  /** Content-addressed blob cache (per owner, bounded). Note text never reaches the database. */
  private cache=new Map<string,string>();private cacheBytes=0;
  constructor(readonly db:Database,readonly options:NotesOptions,readonly http=new GitHubHttp()) {this.cipher=new TokenCipher(options.encryptionKey);}
  private aad(owner:string) {return `${owner}:notes`;}
  private repoPath(c:NotesConnection,suffix:string) {return `/repos/${c.repo}${suffix}`;}

  /** Trusted operator path only (scripts/notes.ts); the token never comes from chat. */
  async connect(owner:string,input:{repo:string;branch:string;root:string;token:string}):Promise<{head:string}> {
    const [repoOwner,repoName,...rest]=input.repo.split('/');
    if(rest.length||!repoOwner||!repoName||!/^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/.test(repoOwner)||!/^[A-Za-z0-9._-]{1,100}$/.test(repoName)||['.','..'].includes(repoName))throw new NotesError('invalid');
    if(!/^[A-Za-z0-9._/-]{1,100}$/.test(input.branch)||input.branch.includes('..')||!/^[\x21-\x7e]{20,255}$/.test(input.token))throw new NotesError('invalid');
    const root=vaultPath(input.root,'folder');
    if((this.options.forbiddenRepos??[]).some(r=>r.toLowerCase()===input.repo.toLowerCase()))throw new NotesError('permission');
    const probe:NotesConnection={owner,repo:`${repoOwner}/${repoName}`,branch:input.branch,root,token:input.token,generation:'',lastCommit:null};
    const repo=repoSchema.parse(await this.http.request(input.token,this.repoPath(probe,'')));
    if(!repo.private||repo.archived||repo.permissions?.push===false)throw new NotesError('permission');
    const head=branchSchema.parse(await this.http.request(input.token,this.repoPath(probe,`/branches/${encodePath(input.branch)}`))).commit.sha;
    if(root) {
      const tree=await this.tree(probe,head);
      if(!tree.folders.has(''))throw new NotesError('missing');
    }
    await asUser(this.db,owner,client=>client.query(`INSERT INTO nexo.notes_connections(owner_id,repo_owner,repo_name,branch,root_path,credentials,last_commit_sha,synced_at)
      VALUES($1,$2,$3,$4,$5,$6,$7,now()) ON CONFLICT(owner_id) DO UPDATE SET repo_owner=excluded.repo_owner,repo_name=excluded.repo_name,branch=excluded.branch,
      root_path=excluded.root_path,credentials=excluded.credentials,generation=gen_random_uuid(),last_commit_sha=excluded.last_commit_sha,synced_at=now()`,
    [owner,repoOwner,repoName,input.branch,root,this.cipher.encrypt(this.aad(owner),{token:input.token}),head]));
    return {head};
  }
  async disconnect(owner:string):Promise<void> {
    await asUser(this.db,owner,client=>client.query('DELETE FROM nexo.notes_connections WHERE owner_id=$1',[owner]));
  }
  async connection(client:Queryable,owner:string):Promise<NotesConnection> {
    const row=(await client.query('SELECT repo_owner,repo_name,branch,root_path,credentials,generation,last_commit_sha FROM nexo.notes_connections WHERE owner_id=$1',[owner])).rows[0];
    if(!row)throw new NotesError('not_connected');
    return {owner,repo:`${String(row.repo_owner)}/${String(row.repo_name)}`,branch:String(row.branch),root:String(row.root_path),
      token:(()=>{try {return this.cipher.decrypt<{token:string}>(this.aad(owner),String(row.credentials)).token;}catch{throw new NotesError('reconnect');}})(),generation:String(row.generation),lastCommit:row.last_commit_sha?String(row.last_commit_sha):null};
  }
  private head(c:NotesConnection) {
    return this.http.request(c.token,this.repoPath(c,`/branches/${encodePath(c.branch)}`)).then(v=>branchSchema.parse(v).commit.sha);
  }
  /** Vault view at one commit: notes and folders relative to the configured root. */
  private async tree(c:NotesConnection,commit:string) {
    const tree=treeSchema.parse(await this.http.request(c.token,this.repoPath(c,`/git/trees/${commit}?recursive=1`)));
    if(tree.truncated)throw new NotesError('too_large');
    const prefix=c.root?`${c.root}/`:'';
    const notes=new Map<string,{sha:string;size:number}>();const folders=new Set<string>();
    if(!c.root)folders.add('');
    for(const entry of tree.tree) {
      if(c.root&&entry.path===c.root&&entry.type==='tree'){folders.add('');continue;}
      if(!entry.path.startsWith(prefix))continue;
      const rel=entry.path.slice(prefix.length);if(!rel||hidden(rel))continue;
      if(entry.type==='tree')folders.add(rel);
      else if(entry.type==='blob'&&/\.md$/i.test(rel))notes.set(rel,{sha:entry.sha,size:entry.size??0});
    }
    return {notes,folders};
  }
  private async blob(c:NotesConnection,blobSha:string):Promise<string> {
    const key=`${c.owner}:${blobSha}`;const hit=this.cache.get(key);
    if(hit!==undefined){this.cache.delete(key);this.cache.set(key,hit);return hit;}
    const text=decode(blobSchema.parse(await this.http.request(c.token,this.repoPath(c,`/git/blobs/${blobSha}`))).content);
    // Concurrent loads of the same blob must not double count; the budget is in UTF-8 bytes.
    const previous=this.cache.get(key);if(previous!==undefined){this.cache.delete(key);this.cacheBytes-=Buffer.byteLength(previous);}
    this.cache.set(key,text);this.cacheBytes+=Buffer.byteLength(text);
    for(const [k,v] of this.cache){if(this.cacheBytes<=16_000_000)break;this.cache.delete(k);this.cacheBytes-=Buffer.byteLength(v);}
    return text;
  }
  private async file(c:NotesConnection,path:string):Promise<{sha:string;text:string}> {
    const file=fileSchema.parse(await this.http.request(c.token,this.repoPath(c,`/contents/${encodePath(joinPath(c.root,path))}?ref=${encodeURIComponent(c.branch)}`)));
    return {sha:file.sha,text:decode(file.content)};
  }

  /** The vault's own spelling of an existing folder (accents and case ignored), or undefined. Read-only; used to validate a nickname. */
  async folderExists(client:Queryable,ctx:AssistantContext,input:string):Promise<string|undefined> {
    const c=await this.connection(client,ctx.userId);
    const asked=vaultPath(input.replace(/^\/+|\/+$/g,''),'folder');
    if(!asked)return undefined;
    const {folders}=await this.tree(c,await this.head(c));
    return folders.has(asked)?asked:[...folders].find(x=>fold(x)===fold(asked));
  }
  /** T-067: one note as the user sees it today (`shown`) and as a single answer-step hit (`hit`), same limits as `find`. */
  async readNote(client:Queryable,ctx:AssistantContext,noteId:string):Promise<{shown:string;hit:NoteHit}> {
    const c=await this.connection(client,ctx.userId);
    const path=await this.resolveNote(c,noteId);
    const {text}=await this.file(c,path);
    const shown=`Nota: ${shownPath(path)}\n${text.length>3500?`${text.slice(0,3500)}\n…(nota recortada)`:text||'(nota vacía)'}`;
    const hit:NoteHit={path:shownPath(path),snippet:'',excerpt:text.replace(/\s+/g,' ').trim().slice(0,500)};
    if(text.length<=noteTextChars){hit.text=text;hit.truncated=false;}else{hit.text=`${text.slice(0,noteTextChars)} (recortada)`;hit.truncated=true;}
    return {shown,hit};
  }
  async query(client:Queryable,ctx:AssistantContext,query:NotesQuery):Promise<string> {
    const f=query.fields;
    if(Object.keys(f).some(k=>!['q','noteId','folder'].includes(k)))throw new NotesError('invalid');
    if(query.type==='notes.sync') {
      const reviewed=(await client.query('SELECT reviewed_at FROM nexo.notes_connections WHERE owner_id=$1',[ctx.userId])).rows[0]?.reviewed_at??null;
      const sync=await this.syncChanges(client,ctx.userId);
      await client.query('UPDATE nexo.notes_connections SET reviewed_at=now() WHERE owner_id=$1',[ctx.userId]);
      if(sync===undefined)return 'Empecé a seguir los cambios del repositorio de notas desde ahora.';
      // The hourly scheduler (stage 8) advances the cursor too: add what it detected since the user last asked (max 24 h).
      const earlier=(await client.query(`SELECT DISTINCT ON (path) path,change FROM nexo.notes_changes WHERE owner_id=$1
        AND detected_at>greatest(coalesce($2::timestamptz,'-infinity'),now()-interval '24 hours') AND detected_at<now() ORDER BY path,detected_at DESC LIMIT 60`,[ctx.userId,reviewed])).rows
        .map(r=>({path:String(r.path),change:String(r.change) as NoteChange['change']})).filter(x=>!sync.changes.some(c=>c.path===x.path));
      const changes=[...sync.changes,...earlier];
      const notes=[...(sync.rewritten?['El historial del repositorio fue reescrito (force push): sigo los cambios desde el estado actual.']:[]),
        ...(sync.partial?['Hay más cambios de los que revisé en esta pasada; volvé a consultar para ver el resto.']:[])].join('\n');
      if(!changes.length)return notes||'No hay cambios externos en tus notas desde la última revisión.';
      return `Cambios detectados en GitHub:\n${changes.slice(0,30).map(x=>`- ${shownPath(x.path)} (${changeLabel[x.change]})`).join('\n')}${changes.length>30?`\n…y ${changes.length-30} más.`:''}${notes?`\n${notes}`:''}`;
    }
    const c=await this.connection(client,ctx.userId);
    if(query.type==='notes.get') {
      return (await this.readNote(client,ctx,f.noteId??'')).shown;
    }
    const tree=await this.tree(c,await this.head(c));
    if(query.type==='notes.list') {
      const folder=vaultPath(f.folder??'','folder');
      if(!tree.folders.has(folder))return 'Esa carpeta no existe en tus notas.';
      const prefix=folder?`${folder}/`:'';
      const direct=(p:string)=>p.startsWith(prefix)&&!p.slice(prefix.length).includes('/');
      const subfolders=[...tree.folders].filter(p=>p&&direct(p)).sort().map(p=>`📁 ${p}`);
      const notes=[...tree.notes.keys()].filter(direct).sort().map(p=>`- ${shownPath(p)}`);
      const lines=[...subfolders,...notes];
      return lines.length?lines.slice(0,60).join('\n')+(lines.length>60?`\n…y ${lines.length-60} más.`:''):'La carpeta está vacía.';
    }
    return formatHits(await this.searchIn(c,tree,f.q??''));
  }
  /**
   * Exact vault path first; otherwise the note with that name in any folder (accents and case ignored),
   * also when only the last folders are given («Analisis 3/Fecha Parcial»). Several matches ask which one.
   */
  private async resolveNote(c:NotesConnection,input:string):Promise<string> {
    const exact=notePath(input);
    const tree=await this.tree(c,await this.head(c));
    if(tree.notes.has(exact))return exact;
    const wanted=fold(shownPath(exact));
    const matches=[...tree.notes.keys()].filter(p=>{const shown=fold(shownPath(p));return shown===wanted||shown.endsWith(`/${wanted}`);});
    if(matches.length===1)return matches[0]!;
    throw new NotesError(matches.length?'ambiguous':'missing');
  }
  /** Keyword search for the engine's answer step: same results as notes.search, structured. */
  async find(client:Queryable,ctx:AssistantContext,q:string):Promise<NoteSearch> {
    const c=await this.connection(client,ctx.userId);
    return this.searchIn(c,await this.tree(c,await this.head(c)),q,false,true);
  }
  /**
   * T-063: notes for a trip question. Order: ticket notes (folder Pasajes/Vuelos, by places in the file name), the tickets index note,
   * then the keyword search. Reads the tree once; whole notes, at most 5, no repeats. `find` is not changed.
   */
  async findTrip(client:Queryable,ctx:AssistantContext,f:{topic:'vuelos'|'alojamiento'|'trenes';places:string[];query:string;today:string}):Promise<NoteSearch> {
    const c=await this.connection(client,ctx.userId);
    const tree=await this.tree(c,await this.head(c));
    const out:NoteHit[]=[];const seen=new Set<string>();
    const add=(path:string,text:string,at=0)=>{
      const shown=shownPath(path);if(seen.has(shown)||out.length>=5)return;seen.add(shown);
      const whole=text.length<=noteTextChars;
      const body=whole?text:`${at>0?'(…) ':''}${text.slice(at,at+noteTextChars)} (recortada)`;
      const flat=text.replace(/\s+/g,' ').trim();
      out.push({path:shown,snippet:flat.slice(0,160),excerpt:flat.slice(0,800),text:body,truncated:!whole});
    };
    if(f.topic==='vuelos') {
      const dateOf=(p:string)=>/(\d{4}-\d{2}-\d{2})/.exec(p.split('/').at(-1)!)?.[1]??'';
      const inTickets=(p:string)=>p.split('/').slice(0,-1).some(seg=>['pasajes','vuelos'].includes(fold(seg)));
      const argentine=['cordoba','buenos aires','ezeiza','aeroparque','rosario','mendoza'];
      const scoreOf=(p:string)=>{
        const name=fold(shownPath(p.split('/').at(-1)!));
        return f.places.filter(w=>name.includes(w)||(w==='argentina'&&argentine.some(a=>name.includes(a)))).length;
      };
      const tickets=[...tree.notes.entries()].filter(([p,v])=>inTickets(p)&&v.size<=262144)
        .map(([p,v])=>({p,sha:v.sha,score:scoreOf(p),date:dateOf(p)}))
        .filter(x=>f.places.length?x.score>0:x.date>=f.today)
        .sort((a,b)=>b.score-a.score||a.date.localeCompare(b.date)||a.p.localeCompare(b.p)).slice(0,12);
      let taken=0;
      for(let i=0;i<tickets.length&&taken<3;i+=6) {
        const batch=await Promise.all(tickets.slice(i,i+6).map(async t=>({t,text:await this.blob(c,t.sha)})));
        for(const {t,text} of batch){if(taken>=3||isArchived(text))continue;taken++;add(t.p,text);}
      }
      const index=[...tree.notes.entries()].filter(([p])=>['pasajes','vuelos'].includes(fold(shownPath(p.split('/').at(-1)!)).replace(/^\d+\s+/,'')))
        .sort(([a],[b])=>depth(a)-depth(b)||a.localeCompare(b))[0];
      if(index){const text=await this.blob(c,index[1].sha);if(!isArchived(text))add(index[0],text);}
    }
    if(out.length<5) {
      for(const h of (await this.searchIn(c,tree,f.query,false,true)).results)add(`${h.path}.md`,h.text??h.excerpt,0);
    }
    return {results:out,partial:false,total:out.length};
  }
  /**
   * Follow-up on the last notes answer (T-054): re-reads the stored paths against the current tree. A path that no longer
   * exists (or is invalid) is skipped and returned in `missing`. Whole note up to noteTextChars, like `find`.
   */
  async readPaths(client:Queryable,ctx:AssistantContext,paths:string[]):Promise<{results:NoteHit[];missing:string[]}> {
    const c=await this.connection(client,ctx.userId);
    const tree=await this.tree(c,await this.head(c));
    const found:Array<{path:string;sha:string}>=[];const missing:string[]=[];
    for(const shown of paths.slice(0,20)) {
      let path:string|undefined;
      try {path=notePath(shown);} catch {path=undefined;}
      const entry=path?tree.notes.get(path):undefined;
      if(path&&entry&&entry.size<=262144)found.push({path:shownPath(path),sha:entry.sha});else missing.push(shown);
    }
    const texts=await Promise.all(found.map(f=>this.blob(c,f.sha)));
    const results=found.map(({path},i)=>{
      const text=texts[i]!;const hit:NoteHit={path,snippet:'',excerpt:text.replace(/\s+/g,' ').trim().slice(0,500)};
      if(text.length<=noteTextChars){hit.text=text;hit.truncated=false;}
      else{hit.text=`${text.slice(0,noteTextChars)} (recortada)`;hit.truncated=true;}
      return hit;
    });
    return {results,missing};
  }
  /** Agenda discovery removes exam-type filters and returns literal dated evidence, never a generated event. */
  async findDates(client:Queryable,ctx:AssistantContext,q:string):Promise<NoteSearch> {
    const c=await this.connection(client,ctx.userId);
    return this.searchIn(c,await this.tree(c,await this.head(c)),q,true);
  }
  /**
   * T-056: itineraries (frontmatter `tipo: itinerario`) whose `inicio`..`fin` overlaps first..last (YYYY-MM-DD), read without keywords
   * so «¿qué hago el 28/12?» finds the trip. Same candidate budget as `findDates` (blobs are cached by sha); at most 10 notes.
   * Only the dated-evidence lines are returned (literal note text, as data).
   */
  async findItineraries(client:Queryable,ctx:AssistantContext,first:string,last:string):Promise<NoteSearch> {
    const c=await this.connection(client,ctx.userId);
    const tree=await this.tree(c,await this.head(c));
    const eligible=[...tree.notes.entries()].filter(([,v])=>v.size<=262144).sort(([a],[b])=>depth(a)-depth(b)||a.localeCompare(b));
    const candidates=eligible.slice(0,maxCandidates);const found:NoteHit[]=[];const cut=eligible.length>maxCandidates;let omittedNotes=0;
    for(let i=0;i<candidates.length;i+=6) {
      const batch=await Promise.all(candidates.slice(i,i+6).map(async([path,v])=>({path,text:await this.blob(c,v.sha)})));
      for(const {path,text} of batch) {
        const front=splitFrontmatter(text).frontmatter;
        if(frontValue(front,'tipo')?.toLowerCase()!=='itinerario'||isArchived(text))continue;
        const start=frontValue(front,'inicio'),end=frontValue(front,'fin')??start;
        if(!start||!end||!validDay(start)||!validDay(end)||end<first||start>last)continue;
        if(found.length>=10){omittedNotes++;continue;}
        const evidence=datedEvidence(text);
        found.push({path:shownPath(path),snippet:evidence.lines[0]??'',excerpt:evidence.lines.join('\n'),datedLines:evidence.lines,datedContext:evidence.context,omittedLines:evidence.omitted});
      }
    }
    return {results:found,total:found.length+omittedNotes,omitted:omittedNotes,candidatesCut:cut,partial:cut||omittedNotes>0||found.some(h=>(h.omittedLines??0)>0)};
  }
  /**
   * Every keyword must appear, in any order, in the note's path or text (accents and case ignored).
   * Dates match in any common format; numbers match as whole numbers. One result per note, best first.
   */
  private async searchIn(c:NotesConnection,tree:Awaited<ReturnType<NotesService['tree']>>,raw:string,dated=false,full=false):Promise<NoteSearch> {
    const q=raw.trim();
    if((!q&&!dated)||q.length>200)throw new NotesError('invalid');
    const groups=q?keywordGroups(q):[];
    const eligible=[...tree.notes.entries()].filter(([,v])=>v.size<=262144).sort(([a],[b])=>depth(a)-depth(b)||a.localeCompare(b));
    const candidates=eligible.slice(0,maxCandidates);const candidatesCut=eligible.length>maxCandidates;
    const archivedOk=wantsArchived(q);
    const scored:Array<NoteHit&{sha:string;at:number;matched:number;phrase:boolean;archived:boolean;main:boolean;depth:number;count:number}>=[];
    for(let i=0;i<candidates.length;i+=6) {
      const batch=await Promise.all(candidates.slice(i,i+6).map(async([path,v])=>({path,sha:v.sha,text:await this.blob(c,v.sha)})));
      for(const {path,sha,text} of batch) {
        const evidence=dated?datedEvidence(text):undefined;
        if(evidence&&!evidence.lines.length&&!evidence.omitted)continue;
        const archived=isArchived(text);
        if(archived&&!archivedOk)continue;
        if(archivedOk&&!groups.length&&!archived)continue;
        const mapped=foldMapped(text);const title=fold(shownPath(path));
        let matched=0,first:number|undefined,count=0;
        for(const group of groups) {
          const inText=group.map(n=>findToken(mapped.folded,n)).filter(x=>x>=0);
          count+=Math.max(0,...group.map(n=>countToken(mapped.folded,n)));
          if(inText.length){matched++;first=Math.min(first??Infinity,...inText);continue;}
          if(group.some(n=>findToken(title,n)>=0))matched++;
        }
        if(groups.length&&!matched)continue;
        const at=first===undefined?splitFrontmatter(mapped.source).frontmatter.length:mapped.index[first]!;
        const clip=(before:number,after:number)=>mapped.source.slice(Math.max(0,at-before),at+after).replace(/\s+/g,' ').trim();
        scored.push({path:shownPath(path),snippet:evidence?.lines[0]??clip(60,100),excerpt:evidence?evidence.lines.join('\n'):clip(300,500),
          ...(evidence?{datedLines:evidence.lines,datedContext:evidence.context,omittedLines:evidence.omitted}:{}),sha,at,matched,archived,main:isMainNote(path),depth:depth(path),count,phrase:!!q&&(mapped.folded.includes(fold(q))||title.includes(fold(q)))});
      }
    }
    const complete=scored.filter(s=>s.matched===groups.length);
    const partial=!complete.length;
    const pool=partial?scored.filter(s=>s.matched>=Math.max(1,Math.ceil(groups.length*0.5))):complete;
    // Archived notes last; then full phrase, words found, the folder's main note, the shallower path, more occurrences, and only then alphabetical.
    pool.sort((a,b)=>Number(a.archived)-Number(b.archived)||Number(b.phrase)-Number(a.phrase)||b.matched-a.matched||Number(b.main)-Number(a.main)||a.depth-b.depth||b.count-a.count||a.path.localeCompare(b.path));
    const cap=partial?capPartial:capComplete;
    const top=pool.slice(0,cap);
    // Whole notes for the answer step (T-053): blobs are cached by sha, so this is not a second download of what was just read.
    const texts=full?await Promise.all(top.map(s=>this.blob(c,s.sha))):[];
    const results=top.map(({path,snippet,excerpt,datedLines,datedContext,omittedLines,at},i)=>{
      const hit:NoteHit={path,snippet,excerpt,...(dated?{datedLines:datedLines??[],datedContext:datedContext??[],omittedLines:omittedLines??0}:{})};
      if(full) {
        const text=texts[i]!;
        if(text.length<=noteTextChars){hit.text=text;hit.truncated=false;}
        else{const from=Math.max(0,Math.min(at-1000,text.length-noteTextChars));hit.text=`${from>0?'(…) ':''}${text.slice(from,from+noteTextChars)} (recortada)`;hit.truncated=true;}
      }
      return hit;
    });
    return {total:pool.length,omitted:Math.max(0,pool.length-cap),candidatesCut,results,
      partial:partial||dated&&(candidatesCut||pool.length>cap||pool.some(s=>(s.omittedLines??0)>0))};
  }

  /**
   * Builds the preview fields. Every path is validated before the first GitHub call. A new folder is only ever created
   * after the preview lists each new level and the user confirms; Nexo never renames, moves or deletes.
   */
  async prepare(client:Queryable,ctx:AssistantContext,draft:ActionDraft,aliasOf?:AliasResolver):Promise<ActionDraft> {
    const f=draft.fields;
    // Validation before any GitHub call: hidden folders, «..» and invalid characters never reach the network.
    const asked=draft.type==='notes.create'||draft.type==='notes.folder'?vaultPath((f.folder??'').replace(/^\/+|\/+$/g,''),'folder'):'';
    const file=draft.type==='notes.create'?noteFileName(f.title??''):'';
    const c=await this.connection(client,ctx.userId);
    if(draft.type==='notes.itinerary')return this.prepareItinerary(c,draft);
    if(draft.type==='notes.create'||draft.type==='notes.folder') {
      const tree=await this.tree(c,await this.head(c));
      const {folder,isNew,levels}=await this.resolveFolder(client,ctx.userId,tree,asked,aliasOf);
      // A new folder is only ever created after the preview shows it and the user confirms.
      const newFolder:Record<string,string>=isNew?{_newFolder:folder,_levels:levels.join('|')}:{};
      if(draft.type==='notes.folder') {
        if(!folder)throw new NotesError('invalid');
        if(!isNew)throw new NotesError('folder_exists');
        return {type:draft.type,fields:{folder,...newFolder,_generation:c.generation}};
      }
      const path=joinPath(folder,file);
      if(tree.notes.has(path)||levels.some(level=>indexPath(level)===path))throw new NotesError('exists');
      return {type:draft.type,fields:{...(folder?{folder}:{}),title:f.title!,body:f.body??'',...newFolder,_path:path,_generation:c.generation}};
    }
    if(draft.type==='notes.update') {
      const path=await this.resolveNote(c,f.noteId??'');const mode=f.mode==='reemplazar'?'reemplazar':'agregar';
      const current=await this.file(c,path);
      return {type:draft.type,fields:{noteId:shownPath(path),body:f.body??'',mode,_sha:current.sha,_generation:c.generation}};
    }
    throw new NotesError('invalid');
  }
  /**
   * The city's folder from the vault itself: the note with `tipo: ciudad` whose `ciudad:` matches (accents and case ignored),
   * else the single folder named Paises/<Ciudad> at any depth. Several matches or none: the user is asked, listing what exists. Never creates a folder.
   */
  private async resolveCity(c:NotesConnection,tree:Awaited<ReturnType<NotesService['tree']>>,asked:string):Promise<{folder:string;name:string;entrada?:string;salida?:string}> {
    const wanted=fold(asked).replace(/\s+/g,' ').trim();
    if(!wanted||asked.length>60)throw new NotesError('city_missing');
    const found:Array<{folder:string;name:string;entrada?:string;salida?:string}>=[];let reads=0;
    for(const [path,meta] of tree.notes) {
      if(!path.includes('/')||fold(path.split('/').at(-1)!.replace(/\.md$/i,''))!==wanted||reads++>=10)continue;
      const front=splitFrontmatter(await this.blob(c,meta.sha)).frontmatter;
      if(fold(frontValue(front,'tipo')??'')!=='ciudad'||fold(frontValue(front,'ciudad')??'')!==wanted)continue;
      const stay=(k:string)=>{const v=frontValue(front,k);return v&&validDay(v)?v:undefined;};
      found.push({folder:path.slice(0,path.lastIndexOf('/')),name:frontValue(front,'ciudad')!,...(stay('entrada')?{entrada:stay('entrada')}:{}),...(stay('salida')?{salida:stay('salida')}:{})});
    }
    const folders=[...new Set(found.map(f=>f.folder))];
    if(folders.length>1)throw new NotesError('ambiguous_city',0,folders.sort().slice(0,5));
    if(found[0])return found[0];
    const country=[...tree.folders].filter(x=>{const s=x.split('/');return s.length>=2&&fold(s.at(-2)!)==='paises';}).sort();
    const same=country.filter(x=>fold(x.split('/').at(-1)!)===wanted);
    if(same.length>1)throw new NotesError('ambiguous_city',0,same.slice(0,5));
    if(same[0])return {folder:same[0],name:same[0].split('/').at(-1)!};
    throw new NotesError('city_missing',0,country.map(x=>x.split('/').at(-1)!).slice(0,12));
  }
  /** The preview of a city itinerary: validated days, the note that will be written and which days change. Writes nothing. */
  private async prepareItinerary(c:NotesConnection,draft:ActionDraft):Promise<ActionDraft> {
    const f=draft.fields;
    const {days,warnings}=parseDays(f._items);
    if(!days.length)throw new NotesError('itinerary_size');
    const modo=f.modo==='reemplazar'?'reemplazar':'agregar';
    const tree=await this.tree(c,await this.head(c));
    const city=await this.resolveCity(c,tree,f.ciudad??'');
    const wantedName=itineraryFileName(city.name);
    const existing=[...tree.notes.keys()].find(p=>p===joinPath(city.folder,wantedName))??[...tree.notes.keys()].find(p=>p.slice(0,Math.max(0,p.lastIndexOf('/')))===city.folder&&p.includes('/')&&sameName(p.split('/').at(-1)!,wantedName));
    const path=vaultPath(existing??joinPath(city.folder,wantedName),'note');
    const current=existing?await this.file(c,path):undefined;
    const plan=planMerge(current?.text,days,modo);
    const notes=[...(f._warnings?(JSON.parse(f._warnings) as string[]):[]),...warnings];
    for(const d of days) {
      if((city.entrada&&d.fecha<city.entrada)||(city.salida&&d.fecha>city.salida))notes.push(`El ${ddmm(d.fecha)} está fuera de tu estadía en ${city.name} (${ddmm(city.entrada??city.salida!)}${city.entrada&&city.salida?` al ${ddmm(city.salida)}`:''}); lo cargo igual`);
    }
    return {type:'notes.itinerary',fields:{ciudad:city.name,modo,_items:JSON.stringify(days),_path:path,_sha:current?.sha??'',_generation:c.generation,_new:current?'false':'true',
      _changed:plan.changed.join(','),_created:plan.created.join(','),_kept:plan.kept.join(','),_removed:plan.removed.join(','),_warnings:JSON.stringify([...new Set(notes)].slice(0,12))}};
  }
  /**
   * In this order: nickname (first segment), existing path (accents and case ignored), existing folder whose last segments
   * match (unique, else ask which), a bare new name under the user's notes.default_folder, and an explicit new path.
   * The longest existing prefix of the path wins; what follows it is new (at most 3 levels, 6 deep).
   */
  private async resolveFolder(client:Queryable,owner:string,tree:Awaited<ReturnType<NotesService['tree']>>,input:string,aliasOf?:AliasResolver):Promise<{folder:string;isNew:boolean;levels:string[]}> {
    let asked=input;
    if(asked&&aliasOf) {
      const hit=await aliasOf(asked);const segments=asked.split('/');
      if(hit&&normalize(segments[0]!)===normalize(hit.alias))asked=vaultPath([hit.name,...segments.slice(1)].join('/'),'folder');
    }
    if(!asked)return {folder:'',isNew:false,levels:[]};
    const segments=asked.split('/');
    const exact=(p:string)=>tree.folders.has(p)?p:[...tree.folders].find(x=>x&&fold(x)===fold(p));
    const fresh=(base:string,rest:string[]):{folder:string;isNew:boolean;levels:string[]}=>{
      const levels=rest.map((_,i)=>joinPath(base,rest.slice(0,i+1).join('/')));
      if(levels.length>maxNewLevels||levels.at(-1)!.split('/').length>maxDepth)throw new NotesError('too_deep');
      return {folder:levels.at(-1)!,isNew:true,levels};
    };
    for(let k=segments.length;k>=1;k--) {
      const prefix=segments.slice(0,k).join('/');
      let found=exact(prefix);
      if(found===undefined) {
        const tail=`/${fold(prefix)}`;
        const matches=[...tree.folders].filter(x=>x&&fold(x).endsWith(tail)).sort();
        if(matches.length>1)throw new NotesError('ambiguous_folder',0,matches.slice(0,5));
        found=matches[0];
      }
      if(found!==undefined)return k===segments.length?{folder:found,isNew:false,levels:[]}:fresh(found,segments.slice(k));
    }
    if(segments.length===1) {
      const base=(await client.query("SELECT value FROM nexo.assistant_memories WHERE owner_id=$1 AND topic='notes.default_folder' AND status='active' LIMIT 1",[owner])).rows[0]?.value;
      const baseFolder=typeof base==='string'?exact(vaultPath(base,'folder')):undefined;
      if(baseFolder)return fresh(baseFolder,segments);
    }
    return fresh('',segments);
  }
  /** A new folder level always carries its own index note, so it exists in GitHub and shows up in Obsidian. */
  private newLevels(folder:string,tree:{folders:Set<string>}):string[] {
    const parts=folder.split('/');
    return parts.map((_,i)=>parts.slice(0,i+1).join('/')).filter(level=>!tree.folders.has(level));
  }
  private async today(owner:string):Promise<string> {
    const zone=String((await asUser(this.db,owner,client=>client.query('SELECT timezone FROM nexo.assistant_settings WHERE owner_id=$1',[owner]))).rows[0]?.timezone??'UTC');
    const now=(this.options.now??(()=>new Date()))();
    try {return new Intl.DateTimeFormat('en-CA',{timeZone:zone,year:'numeric',month:'2-digit',day:'2-digit'}).format(now);}
    catch {return now.toISOString().slice(0,10);}
  }
  private doneText(draft:ActionDraft):string {
    const f=draft.fields;
    if(draft.type==='notes.folder')return `Creé la carpeta ${f.folder} en GitHub, con su nota índice ${shownPath(indexPath(f.folder??''))}. Obsidian la va a mostrar en la próxima sincronización de Obsidian Git.`;
    if(draft.type==='notes.itinerary')return `${f._new==='true'?'Creé':'Actualicé'} el itinerario ${shownPath(f._path??'')} en GitHub (${f._changed?.split(',').map(ddmm).join(', ')}). Obsidian lo va a traer en la próxima sincronización de Obsidian Git.`;
    const path=draft.type==='notes.create'?f._path??'':notePath(f.noteId??'');
    return `${draft.type==='notes.create'?'Creé':'Actualicé'} la nota ${shownPath(path)}${f._newFolder?` en la carpeta nueva ${f._newFolder}`:''} en GitHub. Obsidian la va a traer en la próxima sincronización de Obsidian Git.`;
  }
  async execute(ctx:AssistantContext,draft:ActionDraft,key:string):Promise<{text:string}> {
    const f=draft.fields;
    if(!['notes.create','notes.update','notes.folder','notes.itinerary'].includes(draft.type)||!f._generation)throw new NotesError('invalid');
    if(draft.type!=='notes.folder'&&draft.type!=='notes.itinerary'&&(typeof f.body!=='string'||!f.body.trim()||f.body.length>20000))throw new NotesError('invalid');
    const folderOp=draft.type==='notes.folder';
    const path=folderOp?'':draft.type==='notes.create'||draft.type==='notes.itinerary'?vaultPath(f._path??'','note'):notePath(f.noteId??'');
    const folder=folderOp?vaultPath(f.folder??'','folder'):path.includes('/')?path.slice(0,path.lastIndexOf('/')):'';
    if(folderOp&&(!folder||f._newFolder!==folder))throw new NotesError('invalid');
    const claimed=async(client:Queryable)=>{
      const claim=(await client.query(`SELECT id FROM nexo.assistant_operations WHERE owner_id=$1 AND conversation_id=$2
        AND idempotency_key=$3 AND status='executing' AND draft=$4::jsonb FOR UPDATE`,[ctx.userId,ctx.conversationId,key,JSON.stringify(draft)])).rows[0];
      if(!claim)throw new NotesError('permission');
      const connection=await this.connection(client,ctx.userId);
      if(connection.generation!==f._generation)throw new NotesError('conflict');
      return connection;
    };
    // Read-only re-checks first, so a refusal leaves no write attempt behind.
    const c=await asUser(this.db,ctx.userId,claimed);
    // A retry whose commit is already the branch tip is done; any other earlier attempt is never repeated.
    const prior=(await asUser(this.db,ctx.userId,client=>client.query('SELECT status,commit_sha FROM nexo.notes_write_attempts WHERE owner_id=$1 AND operation_key=$2',[ctx.userId,key]))).rows[0];
    if(prior) {
      const known=prior.commit_sha?String(prior.commit_sha):undefined;
      if(known&&(prior.status==='written'||await this.head(c)===known)) {
        if(prior.status!=='written')await asUser(this.db,ctx.userId,client=>client.query(`UPDATE nexo.notes_write_attempts SET status='written' WHERE owner_id=$1 AND operation_key=$2`,[ctx.userId,key]));
        return {text:this.doneText(draft)};
      }
      throw new NotesError('conflict');
    }
    // The tip is read once: the tree checked here is the parent of the atomic commit, so a branch that moves in between fails the update.
    const tip=await this.head(c);const tree=await this.tree(c,tip);
    let content='',base:string|undefined,levels:string[]=[];
    if(draft.type==='notes.itinerary') {
      // The city folder must still exist (nothing here creates folders) and the note must be exactly the one previewed.
      if(!tree.folders.has(folder))throw new NotesError('folder_missing');
      const present=tree.notes.get(path);
      if((present?.sha??'')!==(f._sha??''))throw new NotesError('stale');
      const current=present?await this.file(c,path):undefined;
      if(current&&current.sha!==f._sha)throw new NotesError('stale');
      content=buildItinerary(current?.text,{ciudad:f.ciudad??'',days:parseDays(f._items).days,modo:f.modo==='reemplazar'?'reemplazar':'agregar',today:await this.today(ctx.userId)});
      base=current?.sha;
    } else if(draft.type==='notes.update') {
      if(!f._sha||!sha.safeParse(f._sha).success)throw new NotesError('invalid');
      const current=await this.file(c,path);
      if(current.sha!==f._sha)throw new NotesError('stale');
      content=applyEdit(current.text,f.body!,f.mode==='reemplazar'?'reemplazar':'agregar');base=f._sha;
    } else {
      // Without a confirmed new folder, the folder must still exist: writing would silently create it.
      if(!tree.folders.has(folder)&&f._newFolder!==folder)throw new NotesError('folder_missing');
      levels=folder&&f._newFolder===folder?this.newLevels(folder,tree):[];
      const previewed=f._levels?f._levels.split('|'):undefined;
      if(previewed&&levels.some(level=>!previewed.includes(level)))throw new NotesError('stale');
      if(levels.length>maxNewLevels||(levels.length&&folder.split('/').length>maxDepth))throw new NotesError('too_deep');
      if(folderOp&&!levels.length)throw new NotesError('folder_exists');
      if(!folderOp) {
        if(tree.notes.has(path)||levels.some(level=>indexPath(level)===path))throw new NotesError('exists');
        content=f.body!.endsWith('\n')?f.body!:`${f.body}\n`;
      }
    }
    const date=levels.length?await this.today(ctx.userId):'';
    const files=[...levels.map(level=>({path:indexPath(level),content:indexNote(level,date)})),...(folderOp?[]:[{path,content}])];
    const attempt=(operation:string,target:string)=>asUser(this.db,ctx.userId,async client=>{
      await claimed(client);
      const inserted=await client.query(`INSERT INTO nexo.notes_write_attempts(owner_id,operation_key,path,status) VALUES($1,$2,$3,'attempted') ON CONFLICT DO NOTHING RETURNING operation_key`,[ctx.userId,operation,target]);
      if(inserted.rows.length!==1)throw new NotesError('conflict');
    });
    const record=(operation:string,commit:string,status:'attempted'|'written')=>asUser(this.db,ctx.userId,client=>client.query(
      `UPDATE nexo.notes_write_attempts SET status=$4,commit_sha=$3 WHERE owner_id=$1 AND operation_key=$2`,[ctx.userId,operation,commit,status]));
    const message=folderOp?`nexo: crear carpeta ${folder}`:draft.type==='notes.itinerary'?`nexo: itinerario ${path}`:draft.type==='notes.create'?`nexo: crear nota ${path}${levels.length?' con su carpeta nueva':''}`:`nexo: editar nota ${path}`;
    if(levels.length&&this.options.atomic!==false) {
      // Commit the attempt before the write; an unknown outcome is never rewritten.
      await attempt(key,files.at(-1)!.path);
      const commit=await this.commitFiles(c,tip,files,message,sha=>record(key,sha,'attempted'));
      await record(key,commit,'written');
      return {text:this.doneText(draft)};
    }
    // One file at a time through the Contents API: notes without new levels, edits, and plan B (one commit and one attempt per file).
    for(const [index,file] of (levels.length?files:[{path,content}]).entries()) {
      const operation=index===0?key:`${key}#${index}`;
      await attempt(operation,file.path);
      let commit:string;
      try {
        commit=writeSchema.parse(await this.http.request(c.token,this.repoPath(c,`/contents/${encodePath(joinPath(c.root,file.path))}`),{method:'PUT',body:{
          message:levels.length?`nexo: crear ${file.path}`:message,content:Buffer.from(file.content,'utf8').toString('base64'),branch:c.branch,...(base?{sha:base}:{})}})).commit.sha;
      } catch(error) {
        // GitHub compares the base SHA atomically: 409/422 means someone else changed the note or the folder.
        if(error instanceof NotesError&&(error.status===409||error.status===422))throw new NotesError(folderOp?'folder_exists':'stale');
        throw error;
      }
      await record(operation,commit,'written');
    }
    return {text:this.doneText(draft)};
  }
  /**
   * One atomic commit with the Git Data API: blobs, a tree on top of the tip, a commit with that tip as parent, and a
   * fast-forward-only ref update (never force). If the branch moved, the update fails and nothing is published.
   */
  private async commitFiles(c:NotesConnection,tip:string,files:Array<{path:string;content:string}>,message:string,remember:(commit:string)=>Promise<unknown>):Promise<string> {
    const base=commitTreeSchema.parse(await this.http.request(c.token,this.repoPath(c,`/git/commits/${tip}`))).tree.sha;
    const entries:Array<{path:string;mode:string;type:string;sha:string}>=[];
    for(const file of files) {
      const blob=shaOnly.parse(await this.http.request(c.token,this.repoPath(c,'/git/blobs'),{method:'POST',body:{content:Buffer.from(file.content,'utf8').toString('base64'),encoding:'base64'}}));
      entries.push({path:joinPath(c.root,file.path),mode:'100644',type:'blob',sha:blob.sha});
    }
    const tree=shaOnly.parse(await this.http.request(c.token,this.repoPath(c,'/git/trees'),{method:'POST',body:{base_tree:base,tree:entries}}));
    const commit=shaOnly.parse(await this.http.request(c.token,this.repoPath(c,'/git/commits'),{method:'POST',body:{message,tree:tree.sha,parents:[tip]}})).sha;
    // The commit is known before the branch moves: after an unknown outcome, a branch already at it is recognised as done.
    await remember(commit);
    try {
      await this.http.request(c.token,this.repoPath(c,`/git/refs/heads/${encodePath(c.branch)}`),{method:'PATCH',body:{sha:commit,force:false}});
    } catch(error) {
      if(error instanceof NotesError&&(error.status===409||error.status===422))throw new NotesError('branch_moved');
      throw error;
    }
    return commit;
  }

  /**
   * Incremental polling from the stored commit, oldest first, at most `syncBatch` commits per call.
   * Nexo's own commits are skipped, so there are no loops. The cursor only advances past fully processed
   * commits; a commit listing 300 files (GitHub's per-commit limit) is reported as partial. Undefined on first sync.
   */
  async syncChanges(client:Queryable,owner:string):Promise<NoteSync|undefined> {
    const c=await this.connection(client,owner);const head=await this.head(c);
    const save=(commit:string)=>client.query('UPDATE nexo.notes_connections SET last_commit_sha=$2,synced_at=now() WHERE owner_id=$1',[owner,commit]);
    if(!c.lastCommit){await save(head);return undefined;}
    if(c.lastCommit===head){await save(head);return {changes:[],partial:false,rewritten:false};}
    let compare:z.infer<typeof compareSchema>|undefined;
    try {compare=compareSchema.parse(await this.http.request(c.token,this.repoPath(c,`/compare/${c.lastCommit}...${head}?per_page=${syncBatch}&page=1`)));}
    catch(error) {if(!(error instanceof NotesError&&error.status===404))throw error;}
    // Force push or deleted base: the old cursor is unreachable. Restart from the current state and say so.
    if(!compare||compare.status!=='ahead'){await save(head);return {changes:[],partial:false,rewritten:true};}
    const batch=compare.commits.slice(0,syncBatch);
    if(!batch.length){await save(head);return {changes:[],partial:false,rewritten:false};}
    const own=new Set((await client.query('SELECT commit_sha FROM nexo.notes_write_attempts WHERE owner_id=$1 AND commit_sha=ANY($2::text[])',[owner,batch.map(x=>x.sha)])).rows.map(r=>String(r.commit_sha)));
    const prefix=c.root?`${c.root}/`:'';const seen=new Map<string,NoteChange&{commit:string}>();let partial=compare.total_commits>batch.length;
    for(const commit of batch) {
      if(own.has(commit.sha))continue;
      const files=commitSchema.parse(await this.http.request(c.token,this.repoPath(c,`/commits/${commit.sha}`))).files;
      if(files.length>=300)partial=true;
      for(const file of files) {
        if(!file.filename.startsWith(prefix))continue;
        const rel=file.filename.slice(prefix.length);
        if(!rel||hidden(rel)||!/\.md$/i.test(rel)||rel.length>500)continue;
        seen.set(rel,{path:rel,change:changeKind(file.status),commit:commit.sha});
      }
    }
    const changes=[...seen.values()];
    for(const change of changes)await client.query('INSERT INTO nexo.notes_changes(owner_id,commit_sha,path,change) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING',[owner,change.commit,change.path,change.change]);
    await save(batch.at(-1)!.sha);
    return {changes:changes.map(({path,change})=>({path,change})),partial,rewritten:false};
  }
  /** Manual/operator entrypoint; stage 8 may schedule it. */
  async review(owner:string):Promise<NoteSync|undefined> {return asUser(this.db,owner,client=>this.syncChanges(client,owner));}
}
