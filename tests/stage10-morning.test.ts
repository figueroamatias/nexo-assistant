import { PGlite } from '@electric-sql/pglite';
import { afterEach,beforeEach,describe,expect,it,vi } from 'vitest';
import { adapter,migrate,ownerA,seed } from './helpers/database.js';
import { input } from './helpers/transport.js';
import { EventRepository } from '../src/repositories/events.js';
import { DailySummary } from '../src/automations/summary.js';
import { AutomationRunner } from '../src/automations/runner.js';
import { nextMonday,nextMorning } from '../src/automations/time.js';
import { RemindersService } from '../src/reminders/service.js';
import type { CalendarService } from '../src/calendar/service.js';

let db:PGlite,repo:EventRepository;
const morning=new Date('2026-11-29T13:00:00Z'); // domingo 10:00 en Córdoba

async function openWindow(at=morning) {
  const message=input(`m-${at.getTime()}`,'123456789','text');
  message.payload.timestamp=String(Math.floor(at.getTime()/1000));
  await repo.accept([message]);
}

beforeEach(async()=>{
  db=new PGlite();await migrate(db);await seed(db);repo=new EventRepository(adapter(db));
});
afterEach(async()=>{await db.close();});

describe('horario local de las 10:00',()=>{
  it('programa la próxima mañana respetando zonas y cambios de horario',()=>{
    expect(nextMorning(new Date('2026-11-29T11:00:00Z'),'America/Argentina/Cordoba').toISOString()).toBe('2026-11-29T13:00:00.000Z');
    expect(nextMorning(new Date('2026-11-29T13:00:00Z'),'America/Argentina/Cordoba').toISOString()).toBe('2026-11-30T13:00:00.000Z');
    expect(nextMorning(new Date('2026-03-28T22:00:00Z'),'Europe/Madrid').toISOString()).toBe('2026-03-29T08:00:00.000Z');
    expect(nextMonday('2026-11-29')).toBe('2026-11-30');
  });
});

describe('resumen diario compartido',()=>{
  it('incluye agenda, recordatorios, cantidad y asuntos; el domingo filtra la semana siguiente',async()=>{
    const query=vi.fn(async(_client:unknown,_ctx:unknown,q:{fields:Record<string,string>})=>{
      const days=(Date.parse(q.fields.end!)-Date.parse(q.fields.start!))/86400000;
      return days>2
        ? '- Martes 01/12, 09:00 a 10:00 · Parcial de Física · Facultad\n- Miércoles 02/12, 12:00 a 13:00 · Almuerzo · Principal\n- Viernes 04/12, 18:00 a 19:00 · Gimnasio | Prioridad: alta · Principal'
        : '- Domingo 29/11, 16:00 a 17:00 · Estudiar · Facultad';
    });
    const calendar={query} as unknown as CalendarService;
    const reminders=new RemindersService(adapter(db));
    await db.query(`INSERT INTO nexo.reminders(owner_id,source,title,due_at) VALUES($1,'manual','Llamar', $2)`,[ownerA,new Date('2026-11-29T15:00:00Z')]);
    for(let i=0;i<7;i++)await db.query(`INSERT INTO nexo.gmail_alerts(owner_id,account,message_id,sender,subject,created_at)
      VALUES($1,$2,$3,'omitido',$4,$5)`,[ownerA,i===1?'university':'personal',`mail-${i}`,i===0?'Asunto muy importante '.repeat(8):`Asunto ${i}`,new Date(morning.getTime()-i*60000)]);
    await db.query(`INSERT INTO nexo.notes_changes(owner_id,commit_sha,path,change,detected_at)
      VALUES($1,$2,'Facultad/nota.md','modified',$3)`,[ownerA,'a'.repeat(40),morning]);
    const text=await new DailySummary(adapter(db),{calendar,reminders}).compose(ownerA,morning,{week:true});
    expect(text).toContain('☀️ Buen día, domingo 29/11');
    expect(text).toContain('📅 Agenda:');expect(text).toContain('⏰ Recordatorios:');
    expect(text).toContain('📩 Correos importantes: 7.');expect(text).toContain('Asunto 1 (facultad)');
    expect(text).not.toContain('omitido');expect(text.split('\n').filter(line=>line.startsWith('- Asunto'))).toHaveLength(5);
    expect(text).toContain('Semana que viene (lun 30/11 – dom 06/12)');
    expect(text).toContain('Parcial de Física');expect(text).toContain('Prioridad: alta');expect(text).not.toContain('Almuerzo');
    expect(text.length).toBeLessThanOrEqual(3500);expect(query).toHaveBeenCalledTimes(2);
  });

  it('el envío de las 10 y el primer mensaje comparten una marca e idempotencia',async()=>{
    // enqueue_notification descarta avisos ya vencidos según now() de la base: el día tiene que ser futuro.
    const day=new Date(Date.now()+86400000).toISOString().slice(0,10),at=new Date(`${day}T13:00:00Z`); // 10:00 en Córdoba
    await openWindow(at);const summary=new DailySummary(adapter(db));
    expect(await summary.forMorning(ownerA,at)).toBe('sent');
    expect(await summary.forMorning(ownerA,new Date(at.getTime()+1000))).toBe('skipped');
    expect(await summary.forFirstMessage(ownerA,new Date(at.getTime()+2000))).toBeUndefined();
    expect((await db.query<{n:number}>(`SELECT count(*)::int n FROM nexo.outgoing_messages
      WHERE owner_id=$1 AND notification_key=$2`,[ownerA,`summary:morning:${day}`])).rows[0]!.n).toBe(1);
  });

  it('si el primer mensaje reclama el día, a las 10 no se encola nada',async()=>{
    await openWindow();const summary=new DailySummary(adapter(db));
    expect(await summary.forFirstMessage(ownerA,new Date('2026-11-29T12:00:00Z'))).toContain('Buen día');
    expect(await summary.forMorning(ownerA,morning)).toBe('skipped');
    expect((await db.query<{n:number}>('SELECT count(*)::int n FROM nexo.outgoing_messages WHERE owner_id=$1',[ownerA])).rows[0]!.n).toBe(0);
  });

  it('con ventana cerrada no guarda ni reclama; el primer mensaje recibe el resumen actualizado',async()=>{
    await openWindow(new Date(morning.getTime()-25*3600000));const summary=new DailySummary(adapter(db));
    expect(await summary.forMorning(ownerA,morning)).toBe('deferred');
    expect((await db.query<{d:string|null}>('SELECT last_summary_on::text d FROM nexo.assistant_settings WHERE owner_id=$1',[ownerA])).rows[0]!.d).toBeNull();
    expect(await summary.forFirstMessage(ownerA,new Date(morning.getTime()+3600000))).toContain('Buen día');
  });

  it('después de las 12 deja el resumen para el primer mensaje',async()=>{
    await openWindow(new Date('2026-11-29T15:30:00Z'));const summary=new DailySummary(adapter(db));
    expect(await summary.forMorning(ownerA,new Date('2026-11-29T15:30:00Z'))).toBe('deferred');
    expect(await summary.forFirstMessage(ownerA,new Date('2026-11-29T15:31:00Z'))).toContain('Buen día');
  });

  it('el runner crea summary.morning, registra el resultado y vuelve a programar a las 10 locales',async()=>{
    await openWindow();
    await db.query('UPDATE nexo.assistant_settings SET timezone=$2 WHERE owner_id=$1',[ownerA,'America/Argentina/Cordoba']);
    await db.query(`INSERT INTO nexo.calendar_connections(owner_id,credentials,expires_at) VALUES($1,'x',now()+interval '1 hour')`,[ownerA]);
    const calendar={syncFor:vi.fn(async()=>''),query:vi.fn(async()=>'No hay eventos en ese intervalo.')} as unknown as CalendarService;
    const summary=new DailySummary(adapter(db),{calendar});const log=vi.fn();
    const runner=new AutomationRunner(adapter(db),{calendar,summary},log);
    await runner.forOwner(ownerA);
    const initial=(await db.query<{next_run_at:Date}>(`SELECT next_run_at FROM nexo.automation_runs WHERE owner_id=$1 AND task='summary.morning'`,[ownerA])).rows[0]!;
    expect(new Intl.DateTimeFormat('en-CA',{timeZone:'America/Argentina/Cordoba',hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).format(new Date(initial.next_run_at))).toBe('10:00');
    await db.query(`UPDATE nexo.automation_runs SET next_run_at=now()-interval '1 second' WHERE owner_id=$1 AND task='summary.morning'`,[ownerA]);
    await runner.forOwner(ownerA);
    expect(log).toHaveBeenCalledWith(expect.objectContaining({code:'morning_summary',status:expect.stringMatching(/sent|skipped|deferred/)}));
    const next=(await db.query<{next_run_at:Date}>(`SELECT next_run_at FROM nexo.automation_runs WHERE owner_id=$1 AND task='summary.morning'`,[ownerA])).rows[0]!;
    expect(new Intl.DateTimeFormat('en-CA',{timeZone:'America/Argentina/Cordoba',hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).format(new Date(next.next_run_at))).toBe('10:00');
  });
});

it('la migración conserva tareas anteriores, acepta summary.morning y rechaza valores ajenos',async()=>{
  await db.query("INSERT INTO nexo.automation_runs(owner_id,task) VALUES($1,'calendar'),($1,'summary.morning')",[ownerA]);
  await expect(db.query("INSERT INTO nexo.automation_runs(owner_id,task) VALUES($1,'otro')",[ownerA])).rejects.toThrow();
});
