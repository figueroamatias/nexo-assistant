import { CalendarError } from '../calendar/http.js';

/** Notes failures carry their own user messages; GitHub text never reaches the user. */
export class NotesError extends CalendarError {
  /** Folder paths offered when the request is ambiguous (never GitHub text). */
  constructor(code:string,status=0,readonly options:readonly string[]=[]) {super(code,status);}
}

/**
 * Minimal GitHub REST client: fixed host, bounded bodies, no redirects and no
 * provider text in errors. Tokens only travel in the authorization header.
 */
export class GitHubHttp {
  constructor(private fetcher:typeof fetch=fetch,private sleep:(ms:number)=>Promise<void>=ms=>new Promise(resolve=>setTimeout(resolve,ms))) {}
  private async body(response:Response,limit:number):Promise<string> {
    const reader=response.body?.getReader();if(!reader)return '';
    const chunks:Uint8Array[]=[];let length=0;
    try {for(;;) {const part=await reader.read();if(part.done)break;length+=part.value.length;if(length>limit){await reader.cancel();throw new NotesError('response_limit');}chunks.push(part.value);}}
    finally {reader.releaseLock();}
    return Buffer.concat(chunks).toString('utf8');
  }
  async request(token:string,path:string,init:{method?:'GET'|'PUT'|'POST'|'PATCH';body?:unknown}={}):Promise<unknown> {
    if(!path.startsWith('/repos/')||/[\r\n\s#]/.test(path)||path.split(/[/?]/).some(s=>s==='..'||s==='.'||/^%2e%2e$/i.test(s)))throw new NotesError('invalid');
    const method=init.method??'GET';
    for(let attempt=0;;attempt++) {
      const controller=new AbortController();const timer=setTimeout(()=>controller.abort(),15000);
      try {
        const response=await this.fetcher(`https://api.github.com${path}`,{method,redirect:'error',signal:controller.signal,headers:{
          authorization:`Bearer ${token}`,accept:'application/vnd.github+json','x-github-api-version':'2022-11-28','user-agent':'nexo-bot',
          ...(init.body?{'content-type':'application/json'}:{})},...(init.body?{body:JSON.stringify(init.body)}:{})});
        const limited=response.status===429||(response.status===403&&response.headers.get('x-ratelimit-remaining')==='0');
        if(method==='GET'&&attempt<2&&(limited||response.status>=500)) {
          await response.body?.cancel();
          await this.sleep(Math.min(5000,Math.max(250*2**attempt,Number(response.headers.get('retry-after')??0)*1000)));continue;
        }
        if(!response.ok) {
          const code:Record<number,string>={400:'invalid',401:'reconnect',403:'permission',404:'missing',409:'conflict',422:'unprocessable'};
          await response.body?.cancel();throw new NotesError(limited?'rate_limit':code[response.status]??'unavailable',response.status);
        }
        const raw=await this.body(response,4194304);if(!raw.trim())return {};
        try {return JSON.parse(raw);}catch{throw new NotesError('unavailable');}
      } catch(error) {if(error instanceof NotesError)throw error;throw new NotesError('unavailable');}
      finally {clearTimeout(timer);}
    }
  }
}

const forbidden=/[\p{Cc}\\:*?"<>|#^[\]]/u;
/** Validates a vault-relative path. Hidden segments (.obsidian, .git, .trash) and traversal are refused. */
export function vaultPath(value:string,kind:'note'|'folder'):string {
  const path=value.normalize('NFC').trim().replace(/^\.\/+/,'');
  if(kind==='folder'&&path==='')return '';
  if(path.length>400||path.startsWith('/')||forbidden.test(path))throw new NotesError('invalid');
  const segments=path.split('/');
  if(segments.some(s=>!s||s!==s.trim()||s.startsWith('.')||s.endsWith('.')))throw new NotesError('invalid');
  if(kind==='note'&&!/\.md$/i.test(path))throw new NotesError('invalid');
  return path;
}
/** A note title becomes one file name; it never contains a folder separator. */
export function noteFileName(title:string):string {
  const name=title.normalize('NFC').trim().replace(/\.md$/i,'');
  if(!name||name.length>150||name.includes('/'))throw new NotesError('invalid');
  return vaultPath(`${name}.md`,'note');
}
export const joinPath=(root:string,path:string)=>[root,path].filter(Boolean).join('/');
export const encodePath=(path:string)=>path.split('/').map(encodeURIComponent).join('/');
