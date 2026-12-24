export interface MimePart {
  mimeType?:string|undefined;
  filename?:string|undefined;
  headers?:Array<{name:string;value:string}>|undefined;
  body?:{data?:string|undefined;attachmentId?:string|undefined}|undefined;
  parts?:MimePart[]|undefined;
}
export const maxMimeDepth=10;
const entities:Record<string,string>={amp:'&',lt:'<',gt:'>',quot:'"',apos:"'",nbsp:' '};
function decode(part:MimePart):string {
  const data=part.body?.data;
  if(!data)return '';
  const bytes=Buffer.from(data,'base64url');
  const type=part.headers?.find(h=>h.name.toLowerCase()==='content-type')?.value??'';
  const charset=/charset\s*=\s*"?([\w.:-]+)/i.exec(type)?.[1]?.toLowerCase();
  if(charset==='iso-8859-1'||charset==='latin1')return bytes.toString('latin1');
  return new TextDecoder('utf-8').decode(bytes);
}
function htmlToText(html:string):string {
  return html.replace(/<(script|style)\b[\s\S]*?<\/\1\s*>/gi,' ').replace(/<[^>]*>/g,' ')
    .replace(/&(#x[\da-f]+|#\d+|[a-z]+);/gi,(m,e:string)=>{
      if(e[0]==='#'){
        const code=e[1]?.toLowerCase()==='x'?parseInt(e.slice(2),16):parseInt(e.slice(1),10);
        return code>0&&code<0x110000?String.fromCodePoint(code):' ';
      }
      return entities[e.toLowerCase()]??m;
    }).replace(/\s+/g,' ').trim();
}
const isAttachment=(p:MimePart)=>Boolean(p.filename)||Boolean(p.body?.attachmentId);
function find(part:MimePart,type:string,depth:number):MimePart|undefined {
  if(depth>maxMimeDepth||isAttachment(part))return undefined;
  if(part.mimeType?.toLowerCase()===type&&part.body?.data)return part;
  for(const child of part.parts??[]) {const found=find(child,type,depth+1);if(found)return found;}
  return undefined;
}
/** Pure: readable text of a Gmail payload. Prefers text/plain, falls back to stripped HTML. Never reads attachments. */
export function extractText(payload:MimePart|undefined):string {
  if(!payload)return '';
  const plain=find(payload,'text/plain',0);
  if(plain)return decode(plain).trim();
  const html=find(payload,'text/html',0);
  if(html)return htmlToText(decode(html));
  // Single-part message without a declared type.
  if(!payload.mimeType&&!isAttachment(payload))return decode(payload).trim();
  return '';
}
/** Pure: RFC 2047 `Subject` value. ASCII stays as is; otherwise UTF-8 B-words of at most 75 chars, never splitting a character. */
export function encodeSubject(subject:string):string {
  if(/^[\x20-\x7e]*$/.test(subject))return subject;
  const words:string[]=[];let chunk='';
  const flush=()=>{if(chunk)words.push(`=?UTF-8?B?${Buffer.from(chunk,'utf8').toString('base64')}?=`);chunk='';};
  for(const char of subject) {
    if(Buffer.byteLength(chunk+char,'utf8')>45)flush();
    chunk+=char;
  }
  flush();
  return words.join('\r\n ');
}
/** Pure: subject of a reply, with a single leading `Re:`. */
export const replySubject=(subject:string)=>/^\s*re:/i.test(subject)?subject:`Re: ${subject}`;
/** Pure: chain of the original References plus its Message-ID, bounded so the header stays far below 998 chars per line. */
export function chainReferences(references:string,messageId:string):string {
  const ids=[...(references.match(/<[^\s<>]+>/g)??[]),...(/^<[^\s<>]+>$/.test(messageId)?[messageId]:[])];
  const unique=ids.filter((id,i)=>ids.indexOf(id)===i);
  while(unique.length>1&&unique.join(' ').length>800)unique.shift();
  return unique.join(' ');
}
