import { describe,expect,it } from 'vitest';
import { calendarCategories,calendarColorNames,categorize,colorId } from '../src/calendar/categories.js';
import { eventBody,examTimeQuestion,needsExamTime,recurrenceCount,recurrenceRule,validateCalendarDraft } from '../src/calendar/drafts.js';

describe('tipos, calendarios y colores',()=>{
  it('asigna todos los tipos definidos, incluida salud',()=>{
    expect(calendarCategories).toEqual({
      final:{calendar:'Facultad',color:'rojo',colorId:'11'},parcial:{calendar:'Facultad',color:'naranja',colorId:'6'},
      cursada:{calendar:'Facultad',color:'azul',colorId:'9'},entrega:{calendar:'Facultad',color:'azul',colorId:'9'},
      trabajo:{calendar:'Principal',color:'gris',colorId:'8'},social:{calendar:'Principal',color:'verde',colorId:'2'},
      tramite:{calendar:'Principal',color:'violeta',colorId:'3'},salud:{calendar:'Principal',color:'violeta',colorId:'3'},
      otro:{calendar:'Principal'},
    });
  });
  it('exige evidencia literal para tipos académicos y conserva correcciones explícitas',()=>{
    expect(categorize({kind:'final',title:'Final de Física'})).toMatchObject({kind:'final',calendar:'Facultad',color:'rojo'});
    expect(categorize({kind:'final',title:'Física'})).toMatchObject({kind:'otro',calendar:'Principal'});
    expect(categorize({kind:'social',title:'Cena',calendar:'Principal',color:'tomate'})).toMatchObject({kind:'social',calendar:'Principal',color:'rojo'});
  });
  it('conserva el tipo validado al corregir hora o color de un título sin evidencia',()=>{
    const defense=categorize({kind:'final',kindEvidence:'final',title:'Defensa OAE'});
    expect(categorize({...defense,start:'2026-12-10T10:00:00-03:00'})).toMatchObject({kind:'final',calendar:'Facultad',color:'rojo'});
    expect(categorize({...defense,color:'salvia'})).toMatchObject({kind:'final',calendar:'Facultad',color:'verde'});
  });
  it('acepta los 11 nombres de Google y los nombres de color acordados',()=>{
    expect(calendarColorNames).toHaveLength(11);
    for(const name of calendarColorNames)expect(colorId(name)).toMatch(/^\d{1,2}$/);
    expect(colorId('verde')).toBe('2');expect(colorId('violeta')).toBe('3');expect(colorId('naranja')).toBe('6');
    expect(colorId('gris')).toBe('8');expect(colorId('azul')).toBe('9');expect(colorId('rojo')).toBe('11');
    expect(()=>colorId('inexistente')).toThrow('invalid_color');
  });
});

describe('hora y recurrencia',()=>{
  const recurring={type:'calendar.create' as const,fields:{title:'Cursada',kind:'cursada',calendar:'Facultad',color:'azul',
    start:'2026-12-02T14:00:00-03:00',end:'2026-12-02T16:00:00-03:00',timezone:'America/Argentina/Cordoba',repeatDays:'lu,mi',repeatUntil:'2026-12-18'}};
  it('expone la pregunta de hora para finales/parciales y conserva todo el día',()=>{
    expect(needsExamTime({kind:'final'})).toBe(true);expect(needsExamTime({kind:'parcial',allDay:'true'})).toBe(false);
    expect(examTimeQuestion).toBe('¿A qué hora es? Si no sabés, decime “todo el día”.');
    expect(eventBody({type:'calendar.create',fields:{title:'Parcial',kind:'parcial',calendar:'Facultad',color:'naranja',start:'2026-12-11',end:'2026-12-12',allDay:'true'}})).toMatchObject({
      start:{date:'2026-12-11'},end:{date:'2026-12-12'},colorId:'6',
    });
  });
  it('arma RRULE local, cuenta clases y valida los límites',()=>{
    expect(recurrenceRule(recurring.fields)).toBe('RRULE:FREQ=WEEKLY;BYDAY=MO,WE;UNTIL=20261219T025959Z');
    expect(recurrenceCount(recurring.fields)).toBe(5);
    expect(eventBody(recurring)).toMatchObject({colorId:'9',recurrence:['RRULE:FREQ=WEEKLY;BYDAY=MO,WE;UNTIL=20261219T025959Z']});
    expect(()=>validateCalendarDraft({type:'calendar.create',fields:{...recurring.fields,repeatDays:'lu,x'}})).toThrow('invalid_recurrence');
    expect(()=>validateCalendarDraft({type:'calendar.create',fields:{...recurring.fields,repeatUntil:'2028-01-01'}})).toThrow('invalid_recurrence');
    expect(()=>validateCalendarDraft({type:'calendar.create',fields:{...recurring.fields,agentReminders:'60'}})).toThrow('invalid_recurrence');
  });
});
