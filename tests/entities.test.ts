import { describe,expect,it } from 'vitest';
import { decodeModelStrings,decodeModelText } from '../src/assistant/entities.js';

describe('model text entities (live T-038, 2026-11-24)',()=>{
  it('decodes named and numeric entities the user did not type, once',()=>{
    expect(decodeModelText('prueba de recuperaci&oacute;n','prueba de recuperación')).toBe('prueba de recuperación');
    expect(decodeModelText('&ntilde;and&uacute; &iquest;qu&eacute;? A&amp;B &quot;x&quot; &#191; &#xF1;','')).toBe('ñandú ¿qué? A&B "x" ¿ ñ');
    expect(decodeModelText('&amp;oacute;','')).toBe('&oacute;');
  });
  it('keeps plain text, unknown entities, control characters and an entity the user typed',()=>{
    for(const plain of ['ñandú ¿qué? A&B "x" «y»','Tom & Jerry','a &b c','100%&'])expect(decodeModelText(plain,'')).toBe(plain);
    expect(decodeModelText('&foo; &#0; &#7; &#xD800;','')).toBe('&foo; &#0; &#7; &#xD800;');
    expect(decodeModelText('escribir &amp; en HTML','escribir &amp; en HTML')).toBe('escribir &amp; en HTML');
  });
  it('walks every string of an interpretation and leaves keys and other values alone',()=>{
    expect(decodeModelStrings({kind:'draft',draft:{type:'reminder.create',fields:{title:'Revisi&oacute;n',before:'0'}},n:1,ok:true,list:['&iexcl;s&iacute;!']},''))
      .toEqual({kind:'draft',draft:{type:'reminder.create',fields:{title:'Revisión',before:'0'}},n:1,ok:true,list:['¡sí!']});
  });
});
