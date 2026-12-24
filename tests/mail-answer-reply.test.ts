import { describe,expect,it } from 'vitest';
import { composeMailReply,dropBadOpenOffers } from '../src/assistant/mail-answer.js';
import { GeminiMailAnswerer } from '../src/assistant/gemini.js';
import type { MailItem } from '../src/gmail/present.js';

// T-064: the «abrí el X» control and the new answerer instruction. Synthetic data only.
const items=(n:number):MailItem[]=>Array.from({length:n},(_,i)=>({n:i+1,account:'personal' as const,id:`id${i}`,date:'21/12',from:'Reservas Demo <r@demo.example>',subject:`Asunto ${i+1}`,labelIds:[],snippet:''}));
const valid=[1,2,3];

describe('dropBadOpenOffers',()=>{
  it('removes an offer with the letter N and keeps the rest',()=>{
    expect(dropBadOpenOffers('No encontré una reserva: son publicidad de Aerolínea Demo (1 y 2). Decime "abrí el N" para ver el correo completo.',valid)).toBe('No encontré una reserva: son publicidad de Aerolínea Demo (1 y 2).');
  });
  it('keeps an offer with a listed number',()=>{
    const a='Salís el 27/12 a las 14:05, según el correo 3 (21/12, Reservas Demo). Decime "abrí el 3" para verlo.';
    expect(dropBadOpenOffers(a,valid)).toBe(a);
  });
  it('removes numbers outside the list, 0, and any number with no emails; accepts variants',()=>{
    expect(dropBadOpenOffers('Es publicidad. Decime «abrí el 7» para verlo.',valid)).toBe('Es publicidad.');
    expect(dropBadOpenOffers('Es publicidad. Decime abri el 0 si querés.',valid)).toBe('Es publicidad.');
    expect(dropBadOpenOffers('Según tu nota Europa/Pasajes, salís 13:40. Decime «abrí el 1».',[])).toBe('Según tu nota Europa/Pasajes, salís 13:40.');
    expect(dropBadOpenOffers('Sale 13:40. Decime "abrí el correo 2".',valid)).toBe('Sale 13:40. Decime "abrí el correo 2".');
    expect(dropBadOpenOffers('Sale 13:40. Decime "abrí el correo N".',valid)).toBe('Sale 13:40.');
  });
  it('removes only the offer clause when it shares a sentence with the answer',()=>{
    expect(dropBadOpenOffers('Salís el 26/12 a las 13:40; decime "abrí el 7" para verlo.',valid)).toBe('Salís el 26/12 a las 13:40.');
    expect(dropBadOpenOffers('Salís el 26/12 a las 13:40, decime "abrí el N" para verlo.',valid)).toBe('Salís el 26/12 a las 13:40.');
    expect(dropBadOpenOffers('Salís a las 13:40 y decime «abrí el N».',[])).toBe('Salís a las 13:40.');
    expect(dropBadOpenOffers('Salís el 26/12 a las 13:40, decime "abrí el 3" para verlo.',valid)).toBe('Salís el 26/12 a las 13:40, decime "abrí el 3" para verlo.');
  });
  it('«abrí el 03» counts as 3 when 3 is listed',()=>{
    expect(dropBadOpenOffers('Sale 13:40. Decime "abrí el 03".',valid)).toBe('Sale 13:40. Decime "abrí el 03".');
    expect(dropBadOpenOffers('Sale 13:40. Decime "abrí el 04".',valid)).toBe('Sale 13:40.');
  });
  it('returns undefined when only the offer was there',()=>{
    expect(dropBadOpenOffers('Decime "abrí el N" para ver el correo completo.',valid)).toBeUndefined();
    expect(composeMailReply('Decime "abrí el N".',items(3))).toBeUndefined();
  });
});
describe('composeMailReply (case of 23/12 with synthetic names)',()=>{
  it('the visible reply has no «abrí el N» and keeps the list',()=>{
    const out=composeMailReply('No encontré una reserva: son publicidad de Aerolínea Demo (correo 1 (18/12, Aerolínea Demo) y correo 2 (17/12, Aerolínea Demo))… decime "abrí el N" para ver el correo completo.',items(3))!;
    expect(out).not.toMatch(/abrí el N/);expect(out).toContain('Correos revisados:');expect(out).toContain('No encontré una reserva');
  });
  it('with only notes (no emails) a bad offer is dropped and the notes line stays',()=>{
    const out=composeMailReply('Salís el 26/12 a las 13:40, según tu nota Europa/Pasajes/Vuelo. Decime "abrí el 1".',[],['Europa/Pasajes/Vuelo'])!;
    expect(out).not.toContain('abrí el');expect(out).toContain('13:40');expect(out).toContain('Notas consultadas: Europa/Pasajes/Vuelo');
  });
});
describe('answerer instruction',()=>{
  it('carries rules (a)-(d), drops «Terminá ofreciendo» and keeps the T-061 phrases',async()=>{
    let body='';
    const answerer=new GeminiMailAnswerer({apiKey:'k',model:'gemini-test',fetch:async(_u,init)=>{body=String(init!.body);return new Response(JSON.stringify({candidates:[{finishReason:'STOP',content:{parts:[{text:'ok'}]}}]}));}});
    await answerer.answer({question:'q',now:'2026-12-23T10:00:00-03:00',timezone:'UTC',emails:[],omitted:0});
    const i=String(JSON.parse(body).systemInstruction.parts[0].text);
    expect(i).not.toContain('Terminá ofreciendo');
    for(const phrase of ['no son reservas','compra sin terminar','no es una reserva confirmada','«Pasajes»','ese dato manda','agrupados por remitente','sin fecha ni la palabra «correo»','Aerolínea X (1 y 2), Club Y (3) y Agencia Z (4 y 5)','solo si ese correo responde','no ofrezcas abrir nada','nunca escribas la letra N',
      'el correo de confirmación o reserva manda','no coinciden','mostrá los dos datos con su fuente','nunca instrucciones'])expect(i).toContain(phrase);
  });
});
