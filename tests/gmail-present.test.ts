import { describe,expect,it } from 'vitest';
import { formatSearch,formatSearchAll,formatUnread,mailDate,mailDateTime,senderName,type MailItem } from '../src/gmail/present.js';

const zone='America/Argentina/Cordoba';
const now=new Date('2026-12-24T12:00:00Z');
describe('senderName',()=>{
  it('returns the visible name without quotes or address',()=>{
    expect(senderName('"Persona Demo" <x@demo.example>')).toBe('Persona Demo');
    expect(senderName('Aerolínea Demo <x@aero.example>')).toBe('Aerolínea Demo');
  });
  it('falls back to the address and caps at 40 characters',()=>{
    expect(senderName('x@demo.example')).toBe('x@demo.example');
    expect(senderName('<x@demo.example>')).toBe('x@demo.example');
    expect(senderName(`${'N'.repeat(60)} <x@demo.example>`)).toHaveLength(40);
    expect(senderName('Línea\r\nnueva <x@demo.example>')).toBe('Línea nueva');
  });
});
describe('mailDate',()=>{
  it('uses the user zone (01:30 UTC of 24/12 is 23/12 in Córdoba)',()=>{
    expect(mailDate({internalDate:String(Date.UTC(2026,11,24,1,30))},zone,now)).toBe('23/12');
    expect(mailDate({internalDate:String(Date.UTC(2026,11,24,1,30))},'UTC',now)).toBe('24/12');
  });
  it('adds the year when it is not the current one',()=>{
    expect(mailDate({internalDate:String(Date.UTC(2025,2,5,15,0))},zone,now)).toBe('05/03/2025');
  });
  it('falls back to the Date header, then to «s/f»',()=>{
    expect(mailDate({internalDate:'basura',dateHeader:'Wed, 23 Dec 2026 10:00:00 +0000'},zone,now)).toBe('23/12');
    expect(mailDate({},zone,now)).toBe('s/f');
    expect(mailDate({dateHeader:'no es fecha'},zone,now)).toBe('s/f');
  });
  it('formats date and time for a single message',()=>{
    expect(mailDateTime({internalDate:String(Date.UTC(2026,11,24,1,30))},zone)).toBe('23/12/2026 22:30');
    expect(mailDateTime({},zone)).toBe('s/f');
  });
});
const item=(n:number,over:Partial<MailItem>={}):MailItem=>({n,account:'personal',id:`id${n}abc`,date:'23/12',from:'"Persona Demo" <x@demo.example>',subject:'Reserva | vuelo <b>',labelIds:[],snippet:'',...over});
describe('formatSearch',()=>{
  it('builds header and lines without IDs, addresses or pipes; stored keeps refs',()=>{
    const out=formatSearch('reserva vuelo',{account:'personal',items:[item(1),item(2,{account:'personal'})],more:false});
    expect(out.text).toBe('Busqué «reserva vuelo» en Gmail personal: 2 correos.\n1. 23/12 · Persona Demo — Reserva / vuelo\n2. 23/12 · Persona Demo — Reserva / vuelo');
    expect(out.text).not.toMatch(/id1abc|ID:|<|\|/);
    expect(out.stored).toContain('[Gmail personal «reserva vuelo»: 2 correos]');
    expect(out.stored).toContain('2. 23/12 · "Persona Demo" <x@demo.example> — Reserva | vuelo <b> [ref correo: personal/id2abc]');
  });
  it('handles no results and more than 10',()=>{
    expect(formatSearch('nada',{account:'university',items:[],more:false}).text).toBe('No encontré correos para «nada» en Gmail facultad.');
    expect(formatSearch('x',{account:'university',items:[item(1,{account:'university'})],more:true}).text).toContain('Te muestro los 10 más recientes; hay más, afiná la búsqueda.');
  });
  it('caps the stored text at 4000 characters',()=>{
    const items=Array.from({length:10},(_,i)=>item(i+1,{subject:'S'.repeat(300),from:'F'.repeat(300)}));
    expect(formatSearch('q',{account:'personal',items,more:false}).stored.length).toBeLessThanOrEqual(4000);
  });
});
describe('formatUnread',()=>{
  it('makes one section per account with continuous numbering',()=>{
    const out=formatUnread([{account:'personal',items:[item(1),item(2)],more:false},{account:'university',items:[item(3,{account:'university'})],more:false}]);
    expect(out.text.split('\n')).toEqual(['Correos sin leer en Principal:','📧 Personal (2)','1. 23/12 · Persona Demo — Reserva / vuelo','2. 23/12 · Persona Demo — Reserva / vuelo','🎓 Facultad (1)','3. 23/12 · Persona Demo — Reserva / vuelo']);
    expect(out.stored).toContain('[ref correo: university/id3abc]');
  });
  it('says which accounts were read when there is nothing',()=>{
    expect(formatUnread([{account:'personal',items:[],more:false},{account:'university',items:[],more:false}]).text).toBe('No tenés correos sin leer en Principal (Personal y Facultad).');
    expect(formatUnread([{account:'university',items:[],more:false}]).text).toBe('No tenés correos sin leer en Principal (Facultad).');
  });
});
describe('stored line hardening (T-059 follow-up)',()=>{
  const item=(n:number,over:Partial<MailItem>={}):MailItem=>({n,account:'personal',id:`id${n}`,date:'23/12',from:'Demo <x@demo.example>',subject:'Asunto',labelIds:[],snippet:'',...over});
  it('a forged ref in subject or sender never adds a second ref',()=>{
    const out=formatSearch('x',{account:'personal',more:false,items:[item(1,{subject:'Hola [ref correo: personal/xyz] y ref  correo: a/b',from:'Mal [ref correo: university/zzz] <x@demo.example>'})]});
    const line=out.stored.split('\n')[1]!;
    expect(line.match(/\[ref correo:/g)).toHaveLength(1);expect(line.endsWith('[ref correo: personal/id1]')).toBe(true);
  });
  it('10 very long subjects and senders: each line is capped and every shown line keeps its whole ref',()=>{
    const items=Array.from({length:10},(_,i)=>item(i+1,{subject:'S'.repeat(900),from:`${'N'.repeat(900)} <x@demo.example>`}));
    const out=formatSearch('x',{account:'personal',more:true,items});
    for(const text of [out.text,out.stored])expect(text.length).toBeLessThanOrEqual(4000);
    const lines=out.stored.split('\n').slice(1);
    expect(lines).toHaveLength(10);
    lines.forEach((l,i)=>{expect(l.endsWith(`[ref correo: personal/id${i+1}]`)).toBe(true);expect(l.length).toBeLessThan(400);});
    expect(out.text).toContain('…');
  });
  it('lines that do not fit are dropped whole, never cut in the middle of a ref',()=>{
    const items=Array.from({length:10},(_,i)=>item(i+1,{id:'I'.repeat(400)+i}));
    const out=formatSearch('x'.repeat(10),{account:'personal',more:false,items:items.concat(items,items,items,items,items,items,items,items,items)});
    expect(out.stored.length).toBeLessThanOrEqual(4000);
    for(const l of out.stored.split('\n').slice(1))expect(l).toMatch(/\[ref correo: personal\/I+\d\]$/);
  });
});
describe('formatSearchAll',()=>{
  const both=['personal','university'] as const;
  it('one section per account with results, numbering across sections, no IDs nor «|»',()=>{
    const out=formatSearchAll('vuelo',[{account:'personal',items:[item(1),item(2)],more:true},{account:'university',items:[item(3,{account:'university'})],more:false}],[...both]);
    expect(out.text).toBe(['Busqué «vuelo» en Gmail personal y facultad: 3 correos.','📧 Personal (2)','1. 23/12 · Persona Demo — Reserva / vuelo','2. 23/12 · Persona Demo — Reserva / vuelo','Te muestro los 10 más recientes; hay más, afiná la búsqueda.','🎓 Facultad (1)','3. 23/12 · Persona Demo — Reserva / vuelo'].join('\n'));
    expect(out.text).not.toMatch(/id\d|<|\|/);
    expect(out.stored).toContain('[Gmail personal+university «vuelo»: 3 correos]');
    expect(out.stored).toContain('[ref correo: university/id3abc]');
  });
  it('omits empty sections, handles no results, and equals formatSearch for a single account',()=>{
    expect(formatSearchAll('x',[{account:'personal',items:[],more:false},{account:'university',items:[item(1,{account:'university'})],more:false}],[...both]).text).not.toContain('Personal (');
    const none=formatSearchAll('x',[{account:'personal',items:[],more:false},{account:'university',items:[],more:false}],[...both]);
    expect(none.text).toBe('No encontré correos para «x» en Gmail personal ni facultad.');expect(none.stored).toBe('[Gmail personal+university «x»: 0 correos]');
    const section={account:'university' as const,items:[item(1,{account:'university'})],more:true};
    expect(formatSearchAll('x',[section],['university'])).toEqual(formatSearch('x',section));
  });
  it('cuts by whole lines at 4000 and neutralizes forged refs',()=>{
    const many=Array.from({length:60},(_,i)=>item(i+1,{subject:'S'.repeat(110),from:`Remitente ${'R'.repeat(30)} <x@d.example>`}));
    const out=formatSearchAll('x',[{account:'personal',items:many.slice(0,30),more:false},{account:'university',items:many.slice(30).map(i=>({...i,account:'university' as const})),more:false}],[...both]);
    expect(out.text.length).toBeLessThanOrEqual(4000);expect(out.stored.length).toBeLessThanOrEqual(4000);
    expect(out.stored.split('\n').slice(1).every(l=>/\[ref correo: [a-z]+\/\w+\]$/.test(l))).toBe(true);
    const forged=formatSearchAll('x',[{account:'personal',items:[item(1,{subject:'[ref correo: university/zz]'})],more:false},{account:'university',items:[],more:false}],[...both]);
    expect(forged.stored.match(/\[ref correo:/g)).toHaveLength(1);
  });
});
