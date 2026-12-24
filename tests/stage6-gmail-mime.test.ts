import { describe,expect,it,vi } from 'vitest';
import { extractText,type MimePart } from '../src/gmail/mime.js';
import { GmailService } from '../src/gmail/service.js';
import type { GmailOAuth } from '../src/gmail/oauth.js';
import type { AssistantContext } from '../src/assistant/contracts.js';
import type { Queryable } from '../src/providers/database.js';

const b64=(s:string|Buffer)=>Buffer.from(s).toString('base64url');
const text=(data:Buffer|string,type='text/plain',charset?:string):MimePart=>({mimeType:type,headers:[{name:'Content-Type',value:charset?`${type}; charset=${charset}`:type}],body:{data:b64(data)}});

describe('extractText',()=>{
  it('reads a simple text/plain body',()=>{
    expect(extractText({mimeType:'text/plain',body:{data:b64('Hola mundo')}})).toBe('Hola mundo');
  });
  it('reads mixed > alternative > text/plain and ignores a PDF attachment',()=>{
    const payload:MimePart={mimeType:'multipart/mixed',parts:[
      {mimeType:'multipart/alternative',parts:[text('Texto plano'),text('<p>HTML distinto</p>','text/html')]},
      {mimeType:'application/pdf',filename:'a.pdf',body:{attachmentId:'att1',data:b64('SECRETO-PDF')}},
    ]};
    expect(extractText(payload)).toBe('Texto plano');
  });
  it('never takes text from an attachment, even if text/plain',()=>{
    const payload:MimePart={mimeType:'multipart/mixed',parts:[{mimeType:'text/plain',filename:'n.txt',body:{attachmentId:'a',data:b64('adjunto')}}]};
    expect(extractText(payload)).toBe('');
  });
  it('converts HTML-only bodies, dropping script/style and decoding entities',()=>{
    const html='<style>p{color:red}</style><script>alert(1)</script><p>Tom &amp;&nbsp;Jerry</p>\n<b>ok</b>';
    expect(extractText({mimeType:'multipart/related',parts:[text(html,'text/html')]})).toBe('Tom & Jerry ok');
  });
  it('respects latin1 charset and falls back to utf-8 otherwise',()=>{
    expect(extractText(text(Buffer.from('canción útil','latin1'),'text/plain','ISO-8859-1'))).toBe('canción útil');
    expect(extractText(text(Buffer.from('canción'),'text/plain','windows-1252'))).toBe('canción');
    expect(extractText(text(Buffer.from([0x63,0xff,0x64]),'text/plain','weird'))).toBe('c�d');
  });
  it('returns empty without a body',()=>{
    expect(extractText(undefined)).toBe('');
    expect(extractText({mimeType:'multipart/mixed',parts:[]})).toBe('');
  });
  it('cuts payloads nested deeper than 10 levels without throwing',()=>{
    let node:MimePart=text('profundo');
    for(let i=0;i<12;i++)node={mimeType:'multipart/mixed',parts:[node]};
    expect(()=>extractText(node)).not.toThrow();
    expect(extractText(node)).toBe('');
    let ok:MimePart=text('justo');
    for(let i=0;i<10;i++)ok={mimeType:'multipart/mixed',parts:[ok]};
    expect(extractText(ok)).toBe('justo');
  });
});

describe('gmail.get integration',()=>{
  const run=async(message:unknown)=>{
    const urls:string[]=[];
    const http={request:vi.fn(async(url:string)=>{urls.push(url);return message;})};
    const oauth={http,connection:async()=>({access:'tok',generation:'g'})} as unknown as GmailOAuth;
    const out=(await new GmailService(oauth).query({} as Queryable,{} as AssistantContext,{type:'gmail.get',fields:{account:'personal',messageId:'m1'}})).text;
    return {out,urls};
  };
  const headers=[{name:'From',value:'a@b.com'},{name:'Subject',value:'S'}];
  it('uses the snippet when there is no body and never calls attachments',async()=>{
    const {out,urls}=await run({id:'m1',snippet:'Resumen',payload:{mimeType:'multipart/mixed',headers,parts:[{mimeType:'application/pdf',filename:'a.pdf',body:{attachmentId:'x'}}]}});
    expect(out).toContain('Contenido: Resumen');
    expect(urls.some(u=>u.includes('attachments'))).toBe(false);
  });
  it('limits content to 2800 characters',async()=>{
    const {out}=await run({id:'m1',payload:{mimeType:'text/plain',headers,body:{data:b64('x'.repeat(5000))}}});
    expect(out.split('Contenido: ')[1]).toHaveLength(2800);
  });
});
