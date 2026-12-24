import { PGlite } from '@electric-sql/pglite';
import { afterEach,beforeEach,describe,expect,it,vi } from 'vitest';
import { adapter,migrate,ownerA,ownerB,seed } from './helpers/database.js';
import { input,transportConfig } from './helpers/transport.js';
const config={...transportConfig,WHATSAPP_BUDGET_MICROS:1_000_000};
import { EventRepository } from '../src/repositories/events.js';
import { tick } from '../src/tasks/worker.js';
import { asUser } from '../src/providers/database.js';
import { ConversationEngine } from '../src/assistant/conversation.js';
import type { AssistantContext,Interpretation,LlmPort } from '../src/assistant/contracts.js';
import { RemindersService } from '../src/reminders/service.js';
import { AutomationRunner,gmailAlertText } from '../src/automations/runner.js';
import { DailySummary } from '../src/automations/summary.js';
import { registerAutomationWake } from '../src/automations/routes.js';
import { finalNoticeText,freeWarningText,MetaBudgetActions,metaStatus,paidWarningText } from '../src/services/meta-budget.js';
import { humanBefore,zonedInstant } from '../src/automations/time.js';
import Fastify from 'fastify';
import type { GmailService } from '../src/gmail/service.js';

let db:PGlite,repo:EventRepository;
const sent:Array<{to:string;text:string}>=[];
const services=()=>({config,transport:{sendText:vi.fn(async(to:string,text:string,id:string)=>{sent.push({to,text});return `wamid.${id}`;}),
  downloadAudio:vi.fn(async()=>({bytes:Buffer.from('a'),mime:'audio/ogg'}))},transcriber:{transcribe:vi.fn(async()=>'t')}});
const asA=<T>(fn:(c:import('../src/providers/database.js').Queryable)=>Promise<T>)=>asUser(adapter(db),ownerA,fn);
async function drain(s=services(),rounds=40) {for(let i=0;i<rounds;i++){await tick(repo,s);await db.exec("UPDATE nexo.outgoing_messages SET available_at=now()-interval '1 second' WHERE status='pending'");}return s;}
const unblock=()=>db.exec("UPDATE nexo.outgoing_messages SET available_at=now()-interval '1 second' WHERE status='blocked'");
async function openWindow(id='window') {await repo.accept([input(id,'123456789','text')]);}
const notify=(key:string,body:string,expires=new Date(Date.now()+3600000))=>asA(c=>c.query('SELECT nexo.enqueue_notification($1,$2,$3,$4) AS id',[ownerA,key,body,expires]));
const outgoing=async()=>(await db.query<{body:string;status:string;error_code:string|null;origin:string;notification_key:string|null}>('SELECT body,status,error_code,origin,notification_key FROM nexo.outgoing_messages ORDER BY created_at,id')).rows;
const policy=(sql:string)=>db.exec(`UPDATE nexo.meta_budget_policy SET ${sql}`);

beforeEach(async()=>{
  db=new PGlite();await migrate(db);await seed(db);sent.length=0;
  await db.exec(`UPDATE nexo.send_budgets SET limit_micros=1000000;UPDATE nexo.usage_budgets SET limit_amount=1000000`);
  repo=new EventRepository(adapter(db));
});
afterEach(async()=>{await db.close();});

describe('notifications (service messages started by Nexo)',()=>{
  it('waits while the 24 h window is closed, keeps the message and sends it once the user writes',async()=>{
    await openWindow('old');await db.exec(`UPDATE nexo.incoming_events SET payload=jsonb_set(payload,'{timestamp}',to_jsonb((extract(epoch FROM now())-90000)::bigint::text))`);
    await drain();sent.length=0;
    await notify('reminder:test','⏰ Recordatorio: Parcial');await drain();
    expect(sent).toEqual([]);
    expect((await outgoing()).find(o=>o.origin==='notification')).toMatchObject({status:'blocked',error_code:'window_closed'});
    await openWindow('new');await unblock();await drain();
    expect(sent.map(s=>s.text)).toContain('⏰ Recordatorio: Parcial');
    expect(sent.filter(s=>s.text==='⏰ Recordatorio: Parcial')).toHaveLength(1);
  });
  it('never sends an expired notification and never enqueues the same key twice',async()=>{
    await openWindow();
    const first=await notify('gmail:personal:abc','x',new Date(Date.now()+1000));const again=await notify('gmail:personal:abc','x');
    expect(again.rows[0]!.id).toBe(first.rows[0]!.id);
    await db.exec("UPDATE nexo.outgoing_messages SET expires_at=now()-interval '1 second' WHERE origin='notification'");
    await drain();
    expect(sent.map(s=>s.text)).not.toContain('x');
    expect((await outgoing()).find(o=>o.origin==='notification')).toMatchObject({status:'failed',error_code:'notification_expired'});
  });
});

describe('reminders',()=>{
  it('queues due reminders from SQL alone (pg_cron with Render down), exactly once',async()=>{
    await openWindow();await drain();sent.length=0;
    const id=(await asA(c=>c.query(`INSERT INTO nexo.reminders(owner_id,source,title,due_at) VALUES($1,'manual','Parcial',now()+interval '5 days') RETURNING id`,[ownerA]))).rows[0]!.id;
    await asA(c=>c.query(`INSERT INTO nexo.reminder_notifications(owner_id,reminder_id,minutes_before,notify_at,body) VALUES($1,$2,7200,now()-interval '1 minute','aviso 5 días'),($1,$2,60,now()+interval '4 days','aviso 1 hora')`,[ownerA,id]));
    // Superuser call without owner, like the cron job: no Render process is involved.
    expect((await db.query<{n:number}>('SELECT nexo.enqueue_due_reminders() AS n')).rows[0]!.n).toBe(1);
    expect((await db.query<{n:number}>('SELECT nexo.enqueue_due_reminders() AS n')).rows[0]!.n).toBe(0);
    expect((await outgoing()).filter(o=>o.origin==='notification').map(o=>o.body)).toEqual(['aviso 5 días']);
    await drain();
    expect(sent.map(s=>s.text)).toEqual(['aviso 5 días']);
  });
  it('«parcial en tres semanas, avisame cinco días antes»: preview, confirmation, one notification five days before',async()=>{
    await openWindow();
    const conversation=(await db.query<{id:string;identity_id:string}>('SELECT id,identity_id FROM nexo.conversations WHERE owner_id=$1',[ownerA])).rows[0]!;
    const ctx:AssistantContext={userId:ownerA,conversationId:conversation.id,identityId:conversation.identity_id};
    await db.exec(`INSERT INTO nexo.usage_budgets(owner_id,metric,unit,limit_amount) SELECT owner_id,'llm_tokens','tokens',100000 FROM (VALUES(NULL::uuid),('${ownerA}'::uuid),('${ownerB}'::uuid)) owners(owner_id)`);
    const day=new Date(Date.now()+21*86400000).toISOString().slice(0,10);
    let next:Interpretation={kind:'draft',draft:{type:'reminder.create',fields:{title:'Parcial de Análisis',due:day,before:'7200'}}};
    const reminders=new RemindersService(adapter(db));
    const engine=new ConversationEngine(adapter(db),{interpret:async()=>next} as LlmPort,undefined,{reminders,llmBudgetTokens:100});
    let seq=0;const say=(text:string)=>engine.respond(ctx,{id:`r-${seq++}`,text,kind:'text',receivedAt:new Date()});
    const preview=await say('el parcial es en tres semanas, avisame cinco días antes');
    expect(preview).toContain('programar un recordatorio por WhatsApp');
    expect(preview).toContain('5 días antes');
    expect((await db.query('SELECT count(*)::int n FROM nexo.reminders')).rows[0]).toEqual({n:0});
    const done=await say('sí');
    expect(done).toContain('te voy a avisar por WhatsApp');
    expect(await say('sí')).toContain('No tengo nada pendiente');
    const rows=(await db.query<{minutes_before:number;notify_at:Date;due_at:Date}>(`SELECT n.minutes_before,n.notify_at,r.due_at FROM nexo.reminder_notifications n JOIN nexo.reminders r ON r.id=n.reminder_id`)).rows;
    expect(rows).toHaveLength(1);
    expect(rows[0]!.minutes_before).toBe(7200);
    expect(new Date(rows[0]!.due_at).getTime()).toBe(zonedInstant(day,'09:00','America/Argentina/Cordoba').getTime());
    expect(new Date(rows[0]!.due_at).getTime()-new Date(rows[0]!.notify_at).getTime()).toBe(5*86400000);
    // Editing needs a new confirmation and reschedules (adds one hour before).
    const id=(await db.query<{id:string}>('SELECT id FROM nexo.reminders')).rows[0]!.id;
    next={kind:'draft',draft:{type:'reminder.update',fields:{reminderId:id,before:'7200,60'}}};
    expect(await say('agregá un aviso una hora antes')).toContain('modificar un recordatorio');
    expect((await db.query('SELECT count(*)::int n FROM nexo.reminder_notifications WHERE status=\'pending\'')).rows[0]).toEqual({n:1});
    await say('sí');
    expect((await db.query('SELECT minutes_before FROM nexo.reminder_notifications WHERE status=\'pending\' ORDER BY 1')).rows).toEqual([{minutes_before:60},{minutes_before:7200}]);
    next={kind:'draft',draft:{type:'reminder.cancel',fields:{reminderId:id}}};
    await say('borrá ese recordatorio');await say('sí');
    expect((await db.query('SELECT count(*)::int n FROM nexo.reminder_notifications WHERE status=\'pending\'')).rows[0]).toEqual({n:0});
  });
  // Live T-038 2026-11-24: Gemini returned «prueba de recuperaci&oacute;n» and the preview, the confirmation and the reminder
  // showed the entity. Accents, ñ, «¿», «&» and quotes reach the database and WhatsApp as typed.
  it('reminder titles keep accents, ñ, ¿, & and quotes as typed in preview, confirmation, database and the WhatsApp notice',async()=>{
    await openWindow();await drain();sent.length=0;
    const conversation=(await db.query<{id:string;identity_id:string}>('SELECT id,identity_id FROM nexo.conversations WHERE owner_id=$1',[ownerA])).rows[0]!;
    const ctx:AssistantContext={userId:ownerA,conversationId:conversation.id,identityId:conversation.identity_id};
    await db.exec(`INSERT INTO nexo.usage_budgets(owner_id,metric,unit,limit_amount) SELECT owner_id,'llm_tokens','tokens',100000 FROM (VALUES(NULL::uuid),('${ownerA}'::uuid),('${ownerB}'::uuid)) owners(owner_id)`);
    // Keep this encoding regression independent from slow CI clocks and the reminder's actual cadence.
    const due=new Date(Date.now()+2*86400000).toISOString();
    const typed='prueba de recuperación ñandú ¿qué? A&B "comillas" «latinas» ¡ya!';
    let next:Interpretation={kind:'draft',draft:{type:'reminder.create',fields:{title:'prueba de recuperaci&oacute;n &ntilde;and&uacute; &iquest;qu&eacute;? A&amp;B &quot;comillas&quot; &laquo;latinas&raquo; &#161;ya!',due,before:'0'}}};
    const reminders=new RemindersService(adapter(db));
    const engine=new ConversationEngine(adapter(db),{interpret:async()=>next} as LlmPort,undefined,{reminders,llmBudgetTokens:100});
    let seq=0;const say=(text:string)=>engine.respond(ctx,{id:`ent-${seq++}`,text,kind:'text',receivedAt:new Date()});
    const preview=await say(`recordame ${typed}`);
    expect(preview).toContain(typed);expect(preview).not.toMatch(/&[a-z]+;|&#\d+;/);
    const done=await say('sí');
    expect(done).not.toMatch(/&[a-z]+;|&#\d+;/);
    expect((await db.query('SELECT title FROM nexo.reminders')).rows).toEqual([{title:typed}]);
    await db.exec("UPDATE nexo.reminder_notifications SET notify_at=now()-interval '1 minute'");
    expect((await db.query<{n:number}>('SELECT nexo.enqueue_due_reminders() AS n')).rows[0]!.n).toBe(1);
    await drain();
    const notice=sent.map(s=>s.text).find(t=>t.includes('ñandú'));
    expect(notice).toContain(typed);expect(notice).not.toMatch(/&[a-z]+;|&#\d+;/);
    // Plain characters from the model pass unchanged; an entity the user typed literally is kept.
    next={kind:'draft',draft:{type:'reminder.create',fields:{title:typed,due,before:'0'}}};
    // The request names a time («en 30 minutos»): without one the due day is kept at 09:00 and, after 09:00 local, it is already past.
    expect(await say(`recordame en 30 minutos ${typed}`)).toContain(typed);await say('cancelar');
    next={kind:'draft',draft:{type:'reminder.create',fields:{title:'escribir &amp; en el HTML',due,before:'0'}}};
    expect(await say('recordame en 30 minutos escribir &amp; en el HTML')).toContain('escribir &amp; en el HTML');
  });
  it('delivers Calendar agent reminders and follows moved or cancelled events',async()=>{
    const start=new Date(Date.now()+3*86400000);
    await db.exec(`INSERT INTO nexo.calendar_events(owner_id,event_id,event,agent_reminders) VALUES('${ownerA}','ev1','{"id":"ev1","summary":"Turno médico","start":{"dateTime":"${start.toISOString()}"}}','[1440,60]')`);
    const reminders=new RemindersService(adapter(db));
    await asA(c=>reminders.syncCalendar(c,ownerA));await asA(c=>reminders.syncCalendar(c,ownerA));
    expect((await db.query('SELECT count(*)::int n FROM nexo.reminders')).rows[0]).toEqual({n:1});
    expect((await db.query('SELECT count(*)::int n FROM nexo.reminder_notifications WHERE status=\'pending\'')).rows[0]).toEqual({n:2});
    const moved=new Date(start.getTime()+86400000);
    await db.exec(`UPDATE nexo.calendar_events SET event=jsonb_set(event,'{start,dateTime}','"${moved.toISOString()}"')`);
    await asA(c=>reminders.syncCalendar(c,ownerA));
    expect(new Date((await db.query<{due_at:Date}>('SELECT due_at FROM nexo.reminders')).rows[0]!.due_at).getTime()).toBe(moved.getTime());
    await db.exec(`UPDATE nexo.calendar_events SET event='{"id":"ev1","status":"cancelled"}'`);
    await asA(c=>reminders.syncCalendar(c,ownerA));
    expect((await db.query('SELECT status FROM nexo.reminders')).rows[0]).toEqual({status:'cancelled'});
    expect((await db.query('SELECT count(*)::int n FROM nexo.reminder_notifications WHERE status=\'pending\'')).rows[0]).toEqual({n:0});
  });
});

describe('overdue, suspended and replaced reminder notices (T-022)',()=>{
  const reminders=()=>new RemindersService(adapter(db));
  const sync=()=>asA(c=>reminders().syncCalendar(c,ownerA));
  const enqueue=async()=>(await db.query<{n:number}>('SELECT nexo.enqueue_due_reminders() AS n')).rows[0]!.n;
  const notices=async()=>(await db.query<{minutes_before:number;status:string;outgoing_id:string|null}>('SELECT minutes_before,status,outgoing_id FROM nexo.reminder_notifications ORDER BY minutes_before')).rows;
  const iso=(sql:string)=>`to_jsonb(to_char((${sql}) AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))`;
  const event=(id:string,start:Date,before:number[])=>db.exec(`INSERT INTO nexo.calendar_events(owner_id,event_id,event,agent_reminders)
    VALUES('${ownerA}','${id}','{"id":"${id}","summary":"Evento ${id}","start":{"dateTime":"${start.toISOString()}"}}','${JSON.stringify(before)}')`);
  /** Moves an event, its reminder and notices into the past by `ms`, as if that time had gone by without the cron running. */
  const elapse=(id:string,ms:number)=>db.exec(`
    UPDATE nexo.calendar_events SET event=jsonb_set(event,'{start,dateTime}',${iso(`(event#>>'{start,dateTime}')::timestamptz-interval '${ms} milliseconds'`)}) WHERE event_id='${id}';
    UPDATE nexo.reminders SET due_at=due_at-interval '${ms} milliseconds' WHERE source_ref='${id}';
    UPDATE nexo.reminder_notifications n SET notify_at=notify_at-interval '${ms} milliseconds' FROM nexo.reminders r WHERE r.id=n.reminder_id AND r.source_ref='${id}'`);

  it('the hourly Calendar sync never cancels an overdue notice: it goes out late and marked; if the event passed it is discarded and recorded',async()=>{
    await openWindow();await drain();sent.length=0;
    await event('late',new Date(Date.now()+2*3600000),[60]);       // notice at +1 h
    await event('gone',new Date(Date.now()+2*3600000),[90]);       // notice at +30 min
    await sync();
    await elapse('late',90*60000);                                  // event in 30 min, notice 30 min overdue, never queued
    await elapse('gone',150*60000);                                 // event 30 min ago, notice 2 h overdue, never queued
    await sync();await sync();                                      // the hourly sync keeps both
    expect((await notices()).map(n=>n.status)).toEqual(['pending','pending']);
    expect(await enqueue()).toBe(2);
    expect((await notices()).map(n=>[n.minutes_before,n.status])).toEqual([[60,'queued'],[90,'expired']]);
    await drain();
    expect(sent).toHaveLength(1);
    expect(sent[0]!.text).toMatch(/^⏰ Recordatorio: Evento late .*\(aviso atrasado\)$/);
    expect((await outgoing()).filter(o=>o.origin==='notification')).toHaveLength(1);
  });

  it('while the Meta limit suspends the service notices wait; after reactivation the overdue rule applies',async()=>{
    await openWindow();await drain();sent.length=0;
    await event('cut',new Date(Date.now()+3*3600000),[60]);
    await event('cutgone',new Date(Date.now()+3*3600000),[60]);
    await sync();
    await db.exec(`INSERT INTO nexo.meta_owner_periods(owner_id,period,exhausted_at,final_notice_at) VALUES('${ownerA}',nexo.meta_period('America/Argentina/Cordoba'),now(),now())
      ON CONFLICT(owner_id,period) DO UPDATE SET exhausted_at=now(),final_notice_at=now()`);
    await elapse('cut',150*60000);                                  // event in 30 min, notice 90 min overdue
    await elapse('cutgone',4*3600000);                              // event 1 h ago
    expect(await enqueue()).toBe(0);
    await sync();
    expect((await notices()).map(n=>n.status)).toEqual(['pending','pending']);
    await drain();expect(sent).toHaveLength(0);
    // Next month: counters start again.
    await db.exec(`UPDATE nexo.meta_owner_periods SET period='2000-01'`);
    expect(await enqueue()).toBe(2);
    expect((await notices()).map(n=>n.status).sort()).toEqual(['expired','queued']);
    await drain();
    expect(sent.map(s=>s.text)).toEqual([expect.stringMatching(/Evento cut .*\(aviso atrasado\)$/)]);
  });

  it('moving an event cancels the old queued notice in the same transaction; only the new one goes out',async()=>{
    await openWindow();await drain();sent.length=0;
    await event('mv',new Date(Date.now()+2*3600000),[60]);
    await sync();await elapse('mv',61*60000);
    expect(await enqueue()).toBe(1);                                // queued, the worker has not sent it yet
    const old=(await notices())[0]!.outgoing_id;
    expect(old).toBeTruthy();
    await db.exec(`UPDATE nexo.calendar_events SET event=jsonb_set(event,'{start,dateTime}','"${new Date(Date.now()+5*3600000).toISOString()}"') WHERE event_id='mv'`);
    await sync();
    expect((await db.query('SELECT status,error_code FROM nexo.outgoing_messages WHERE id=$1',[old])).rows[0]).toEqual({status:'failed',error_code:'reminder_replaced'});
    expect((await notices()).map(n=>n.status)).toEqual(['pending']);
    await drain();
    expect(sent.filter(s=>s.text.startsWith('⏰'))).toHaveLength(0);
    // The new notice, when due, is the only one sent, even at the exact time of the cancelled one (event moved back).
    await elapse('mv',4*3600000+60000);                             // event in 59 min, new notice 1 min overdue
    expect(await enqueue()).toBe(1);await drain();
    const notes=sent.filter(s=>s.text.startsWith('⏰'));
    expect(notes).toHaveLength(1);
    expect(notes[0]!.text).not.toContain('atrasado');
  });

  it('editing a reminder by chat cancels its queued notice; the old and the new notice never both go out',async()=>{
    await openWindow();await drain();sent.length=0;
    const conversation=(await db.query<{id:string;identity_id:string}>('SELECT id,identity_id FROM nexo.conversations WHERE owner_id=$1',[ownerA])).rows[0]!;
    const ctx:AssistantContext={userId:ownerA,conversationId:conversation.id,identityId:conversation.identity_id};
    await db.exec(`INSERT INTO nexo.usage_budgets(owner_id,metric,unit,limit_amount) SELECT owner_id,'llm_tokens','tokens',100000 FROM (VALUES(NULL::uuid),('${ownerA}'::uuid),('${ownerB}'::uuid)) owners(owner_id)`);
    const id=(await asA(c=>c.query(`INSERT INTO nexo.reminders(owner_id,source,title,due_at) VALUES($1,'manual','Entrega TP',now()+interval '30 minutes') RETURNING id`,[ownerA]))).rows[0]!.id as string;
    await asA(c=>c.query(`INSERT INTO nexo.reminder_notifications(owner_id,reminder_id,minutes_before,notify_at,body) VALUES($1,$2,60,now()-interval '30 minutes','aviso viejo')`,[ownerA,id]));
    expect(await enqueue()).toBe(1);                                // queued, the worker has not sent it yet
    const old=(await notices())[0]!.outgoing_id;
    const due=new Date(Date.now()+5*3600000).toISOString();
    const next:Interpretation={kind:'draft',draft:{type:'reminder.update',fields:{reminderId:id,due}}};
    const engine=new ConversationEngine(adapter(db),{interpret:async()=>next} as LlmPort,undefined,{reminders:reminders(),llmBudgetTokens:100});
    let seq=0;const say=(text:string)=>engine.respond(ctx,{id:`e-${seq++}`,text,kind:'text',receivedAt:new Date()});
    expect(await say('pasalo a dentro de cinco horas')).toContain('modificar un recordatorio');
    await say('sí');
    expect((await db.query('SELECT status,error_code FROM nexo.outgoing_messages WHERE id=$1',[old])).rows[0]).toEqual({status:'failed',error_code:'reminder_replaced'});
    expect((await notices()).map(n=>n.status)).toEqual(['pending']);
    await drain();
    expect(sent.map(s=>s.text)).not.toContain('aviso viejo');
    expect(sent.filter(s=>s.text.startsWith('⏰'))).toHaveLength(0);
  });
});

describe('Meta monthly limit',()=>{
  it('warns before the end of the free messages, sends the final notice once and suspends replies',async()=>{
    await policy('free_service_limit=5,free_service_warn=3,paid_limit_micros=0,paid_warn_micros=0');
    await openWindow();
    for(let i=0;i<6;i++)await notify(`reminder:n${i}`,`aviso ${i}`);
    await drain();
    const texts=sent.map(s=>s.text);
    expect(texts.filter(t=>t===freeWarningText)).toHaveLength(1);
    expect(texts.filter(t=>t===finalNoticeText)).toHaveLength(1);
    expect(texts.at(-1)).toBe(finalNoticeText);
    expect(sent).toHaveLength(5);
    const status=await asA(c=>metaStatus(c,ownerA));
    expect(status).toMatchObject({free_used:5,exhausted:true});
    expect((await outgoing()).filter(o=>o.status==='blocked').every(o=>o.error_code==='meta_budget_exhausted')).toBe(true);
    // No new replies (and no Gemini/transcription) while suspended; pending reminders are not deleted.
    const s=services();await repo.accept([input('after-cut','123456789','audio')]);await drain(s);
    expect(s.transcriber.transcribe).not.toHaveBeenCalled();
    expect((await db.query('SELECT error_code FROM nexo.jobs ORDER BY created_at DESC LIMIT 1')).rows[0]).toEqual({error_code:'meta_budget_exhausted'});
    const pending=(await db.query<{n:number}>("SELECT count(*)::int n FROM nexo.outgoing_messages WHERE status='blocked'")).rows[0]!.n;
    expect(pending).toBeGreaterThan(0);
    // Next period: counters start again and blocked messages go out; no second final notice.
    await db.exec("UPDATE nexo.meta_periods SET period='2000-01';UPDATE nexo.meta_owner_periods SET period='2000-01'");
    sent.length=0;await unblock();await drain();await unblock();await drain();
    expect(sent.length).toBe(pending);
    expect(sent.map(s=>s.text)).not.toContain(finalNoticeText);
  });
  it('production policy with USD 0 (etapa8 policy --pago 0): message 1,000 is the final notice, no dollar warning, no Gemini after the cut',async()=>{
    // Same values the activation script writes: defaults 1000/900 and paid_warn=LEAST(2500000,0)=0.
    await policy('free_service_limit=1000,free_service_warn=900,paid_limit_micros=0,paid_warn_micros=LEAST(paid_warn_micros,0)');
    // 895 free messages already used this period (a full 1,000-message run is too slow on PGlite).
    await db.exec(`INSERT INTO nexo.meta_periods(phone_number_id,period,free_used) VALUES('${config.META_PHONE_NUMBER_ID}',nexo.meta_period('America/Argentina/Cordoba'),895)`);
    await openWindow('w0');
    for(let i=0;i<110;i++)await notify(`reminder:usd0-${i}`,`aviso ${i}`);
    await drain(services(),130);
    const texts=sent.map(s=>s.text);
    expect(texts).toHaveLength(105);                       // messages 896..1000
    expect(texts.at(-1)).toBe(finalNoticeText);            // message 1,000
    expect(texts.filter(t=>t===finalNoticeText)).toHaveLength(1);
    expect(texts.filter(t=>t===freeWarningText)).toHaveLength(1);
    expect(895+texts.indexOf(freeWarningText)+1).toBeLessThanOrEqual(901); // the warning goes out when crossing 900
    expect(texts.some(t=>/d[oó]lar/i.test(t))).toBe(false);
    expect(await asA(c=>metaStatus(c,ownerA))).toMatchObject({free_used:1000,paid_micros:0,exhausted:true});
    expect((await db.query<{n:number}>("SELECT count(*)::int n FROM nexo.meta_charges WHERE tier='paid'")).rows[0]!.n).toBe(0);
    // After the cut: a new text message never reaches Gemini and nothing else is sent.
    const respond=vi.fn(async()=>'respuesta');
    const s={...services(),config:{...config,CONVERSATION_ENABLED:true},assistant:{respond}};
    sent.length=0;await repo.accept([input('after-usd0','123456789','text')]);await drain(s);
    expect(respond).not.toHaveBeenCalled();
    expect(sent).toHaveLength(0);
    expect((await db.query('SELECT error_code FROM nexo.jobs ORDER BY created_at DESC LIMIT 1')).rows[0]).toEqual({error_code:'meta_budget_exhausted'});
  });
  it('USD budget: warns at 2.50, cuts at 3, keeps room for the final notice, never exceeds the limit',async()=>{
    await policy('free_service_limit=0,free_service_warn=0,paid_limit_micros=3000000,paid_warn_micros=2500000,service_price_micros=250000');
    await openWindow();
    for(let i=0;i<16;i++)await notify(`reminder:p${i}`,`pago ${i}`);
    await drain();
    const texts=sent.map(s=>s.text);
    expect(texts.filter(t=>t==='Che, estás llegando al límite de tres dólares')).toHaveLength(1);
    expect(texts.filter(t=>t===finalNoticeText)).toHaveLength(1);
    const totals=(await db.query<{reserved:string;confirmed:string}>('SELECT paid_reserved_micros::text reserved,paid_confirmed_micros::text confirmed FROM nexo.meta_owner_periods')).rows[0]!;
    expect(Number(totals.reserved)+Number(totals.confirmed)).toBeLessThanOrEqual(3000000);
    expect(Number(totals.reserved)+Number(totals.confirmed)).toBe(sent.length*250000);
    expect(paidWarningText(3000000)).toBe('Che, estás llegando al límite de tres dólares');
  });
  it('unknown cost stays reserved; webhooks reconcile billable/non billable; a late webhook goes to its own period',async()=>{
    await policy('free_service_limit=0,paid_limit_micros=3000000,paid_warn_micros=3000000');
    await openWindow();await drain();
    const out=(await db.query<{id:string;provider_id:string}>("SELECT id,provider_id FROM nexo.outgoing_messages WHERE status='accepted'")).rows[0]!;
    // No verified price: the conservative estimate is reserved and nothing is released without a webhook.
    expect((await db.query('SELECT tier,amount_micros::int,status FROM nexo.meta_charges')).rows[0]).toEqual({tier:'paid',amount_micros:100000,status:'reserved'});
    await db.exec("UPDATE nexo.meta_charges SET period='2000-01';UPDATE nexo.meta_periods SET period='2000-01';UPDATE nexo.meta_owner_periods SET period='2000-01'");
    const status=(billable:boolean)=>({id:out.provider_id,recipient_id:'123456789',status:'sent' as const,timestamp:String(Math.floor(Date.now()/1000)),
      biz_opaque_callback_data:out.id,pricing:{billable,pricing_model:'PMP',category:'service'}});
    await repo.recordStatuses([status(false)],config);
    expect((await db.query("SELECT status,billable FROM nexo.meta_charges")).rows[0]).toEqual({status:'released',billable:false});
    expect((await db.query("SELECT period,paid_reserved_micros::int r FROM nexo.meta_owner_periods")).rows).toEqual([{period:'2000-01',r:0}]);
    await repo.recordStatuses([status(true)],config);
    expect((await db.query("SELECT count(*)::int n FROM nexo.meta_charges WHERE status='reserved'")).rows[0]).toEqual({n:0});
  });
  it('conversational limit change needs confirmation and flags an increase; a user cannot exceed the global limit',async()=>{
    await openWindow();
    const conversation=(await db.query<{id:string;identity_id:string}>('SELECT id,identity_id FROM nexo.conversations WHERE owner_id=$1',[ownerA])).rows[0]!;
    const ctx:AssistantContext={userId:ownerA,conversationId:conversation.id,identityId:conversation.identity_id};
    await db.exec(`INSERT INTO nexo.usage_budgets(owner_id,metric,unit,limit_amount) SELECT owner_id,'llm_tokens','tokens',100000 FROM (VALUES(NULL::uuid),('${ownerA}'::uuid)) owners(owner_id)`);
    let next:Interpretation={kind:'draft',draft:{type:'budget.update',fields:{limit:'5'}}};
    const engine=new ConversationEngine(adapter(db),{interpret:async()=>next} as LlmPort,undefined,{budget:new MetaBudgetActions(adapter(db)),llmBudgetTokens:100});
    let seq=0;const say=(text:string)=>engine.respond(ctx,{id:`b-${seq++}`,text,kind:'text',receivedAt:new Date()});
    // Not the designated administrator: the per-user limit cannot exceed the global one.
    await say('subí el límite a 5 dólares');
    expect(await say('sí')).toContain('no está permitido');
    expect((await asA(c=>metaStatus(c,ownerA))).paid_limit_micros).toBe(3000000);
    await db.exec(`UPDATE nexo.meta_budget_policy SET admin_owner_id='${ownerA}'`);
    const preview=await say('subí el límite a 5 dólares');
    expect(preview).toContain('⚠️ Aumento del límite');
    expect((await asA(c=>metaStatus(c,ownerA))).paid_limit_micros).toBe(3000000);
    await say('sí');
    expect((await asA(c=>metaStatus(c,ownerA))).paid_limit_micros).toBe(5000000);
    next={kind:'query',query:{type:'budget.status',fields:{}}};
    expect(await say('¿cuánto gasté en Meta?')).toContain('USD 5,00');
  });
});

describe('scheduled checks',()=>{
  const gmailStub=(alerts:Array<{sender:string;subject:string;messageId:string}>,fail=false)=>({
    reviewImportant:vi.fn(async(owner:string,_account:string,onAlert?:(c:import('../src/providers/database.js').Queryable,a:{sender:string;subject:string;messageId:string})=>Promise<void>)=>{
      if(fail)throw Object.assign(new Error('reconnect'),{code:'reconnect'});
      await asUser(adapter(db),owner,async c=>{for(const a of alerts)await onAlert?.(c,a);});
      return {alerts,mode:'cursor' as const};
    })}) as unknown as GmailService&{reviewImportant:ReturnType<typeof vi.fn>};
  beforeEach(async()=>{await db.exec(`INSERT INTO nexo.gmail_connections(owner_id,account,email,credentials,expires_at) VALUES('${ownerA}','personal','a@example.test','x',now()+interval '1 hour')`);});
  it('alerts an important mail with sender and subject only, once; the next check waits an hour',async()=>{
    await openWindow();
    const gmail=gmailStub([{sender:'Facultad <info@facu.test>',subject:'Inscripción a finales',messageId:'m1'}]);
    const runner=new AutomationRunner(adapter(db),{gmail});
    expect(await runner.forOwner(ownerA)).toEqual(['gmail.personal:ok']);
    expect(await runner.forOwner(ownerA)).toEqual([]);
    expect(gmail.reviewImportant).toHaveBeenCalledTimes(1);
    await drain();
    expect(sent.map(s=>s.text)).toContain(gmailAlertText('personal','Facultad <info@facu.test>','Inscripción a finales'));
    expect(gmailAlertText('personal','A','B')).toBe('📩 Llegó un correo importante.\nDe: A\nAsunto: B');
    const next=(await db.query<{s:number}>("SELECT extract(epoch FROM next_run_at-now())::int s FROM nexo.automation_runs")).rows[0]!.s;
    expect(next).toBeGreaterThan(3500);
  });
  it('a failed check is retried later and two concurrent passes run it once',async()=>{
    const gmail=gmailStub([],true);
    const runner=new AutomationRunner(adapter(db),{gmail});
    const [a,b]=await Promise.all([runner.forOwner(ownerA),runner.forOwner(ownerA)]);
    expect([...a,...b]).toEqual(['gmail.personal:failed']);
    expect((await db.query('SELECT last_status,last_error,failures FROM nexo.automation_runs')).rows[0]).toEqual({last_status:'failed',last_error:'reconnect',failures:1});
    const retry=(await db.query<{s:number}>("SELECT extract(epoch FROM next_run_at-now())::int s FROM nexo.automation_runs")).rows[0]!.s;
    expect(retry).toBeGreaterThan(200);expect(retry).toBeLessThan(400);
  });
  it('several due checks in one pass: each claim takes exactly one task, all run, no lease is left behind',async()=>{
    // Production 2026-11-19: a claim leased every due task at once but ran only the first; the rest stayed leased 10 min.
    await db.exec(`INSERT INTO nexo.gmail_connections(owner_id,account,email,credentials,expires_at) VALUES('${ownerA}','university','u@example.test','x',now()+interval '1 hour')`);
    const gmail=gmailStub([]);
    const runner=new AutomationRunner(adapter(db),{gmail});
    await runner.forOwner(ownerA);                                    // creates the rows and runs them once
    await db.exec(`UPDATE nexo.automation_runs SET next_run_at=now()-interval '1 minute'`);
    gmail.reviewImportant.mockClear();
    expect((await runner.forOwner(ownerA)).sort()).toEqual(['gmail.personal:ok','gmail.university:ok']);
    expect(gmail.reviewImportant).toHaveBeenCalledTimes(2);
    expect((await db.query<{n:number}>('SELECT count(*)::int n FROM nexo.automation_runs WHERE lease_until IS NOT NULL OR next_run_at<=now()')).rows[0]!.n).toBe(0);
  });
  it('logs when the release does not find its lease (expired and taken by another pass)',async()=>{
    const log=vi.fn();
    const gmail={reviewImportant:vi.fn(async()=>{await db.exec(`UPDATE nexo.automation_runs SET lease_token=gen_random_uuid()`);return {alerts:[],mode:'cursor' as const};})} as unknown as GmailService;
    await new AutomationRunner(adapter(db),{gmail},log).forOwner(ownerA);
    expect(log).toHaveBeenCalledWith({code:'automation_lease_lost',task:'gmail.personal'});
  });
  it('logs each Gmail review with counts per discard reason, never senders or subjects',async()=>{
    const log=vi.fn();
    const gmail={reviewImportant:vi.fn(async()=>({alerts:[],mode:'cursor' as const,seen:3,skipped:{missing:0,read:1,sender_never:0,category:1,not_important:1,duplicate:0}}))} as unknown as GmailService;
    await new AutomationRunner(adapter(db),{gmail},log).forOwner(ownerA);
    expect(log).toHaveBeenCalledWith({code:'gmail_review',account:'personal',mode:'cursor',seen:3,alerts:0,skipped:{missing:0,read:1,sender_never:0,category:1,not_important:1,duplicate:0}});
  });
  it('skips alert-only checks while the Meta limit suspends the service',async()=>{
    await db.exec(`INSERT INTO nexo.meta_owner_periods(owner_id,period,exhausted_at) SELECT '${ownerA}',nexo.meta_period(billing_timezone),now() FROM nexo.meta_budget_policy`);
    const gmail=gmailStub([{sender:'a',subject:'b',messageId:'m2'}]);
    await new AutomationRunner(adapter(db),{gmail}).forOwner(ownerA);
    expect(gmail.reviewImportant).not.toHaveBeenCalled();
  });
});

describe('daily summary and wake-up',()=>{
  it('only the first message of the local day gets the summary',async()=>{
    const summary=new DailySummary(adapter(db));
    const now=new Date();
    expect(await summary.forFirstMessage(ownerA,now)).toContain('Buen día');
    expect(await summary.forFirstMessage(ownerA,new Date(now.getTime()+1000))).toBeUndefined();
    expect(await summary.forFirstMessage(ownerA,new Date(now.getTime()+86400000))).toContain('Buen día');
    expect(await summary.forFirstMessage(ownerB,now)).toContain('Buen día');
  });
  it('prepends the summary to the first reply through the worker',async()=>{
    await openWindow('s1');await openWindow('s2');
    const s={...services(),config:{...config,CONVERSATION_ENABLED:true},assistant:{respond:async()=>'respuesta'},summary:new DailySummary(adapter(db))};
    await drain(s);
    expect(sent[0]!.text).toMatch(/^☀️ Buen día[\s\S]*\n\nrespuesta$/);
    expect(sent[1]!.text).toBe('respuesta');
  });
  it('sends summary and reply as two whole messages, summary first, when they do not fit in one',async()=>{
    const long='☀️ Buen día\n'+'r'.repeat(3488),reply='R'.repeat(1000);
    for(const id of ['a1','a2','a3'])await openWindow(id);
    let first=true;
    const s={...services(),config:{...config,CONVERSATION_ENABLED:true},assistant:{respond:async()=>reply},
      summary:{forFirstMessage:async()=>{if(!first)return undefined;first=false;return long;}}};
    await drain(s);
    expect(sent.map(m=>m.text)).toEqual([long,reply,reply,reply]);
    const rows=await outgoing();
    expect(rows.filter(r=>r.origin==='notification')).toEqual([expect.objectContaining({body:long,status:'accepted',notification_key:expect.stringMatching(/^summary:first:[0-9a-f-]{36}$/)})]);
    expect(rows.filter(r=>r.origin==='reply').every(r=>r.body===reply)).toBe(true);
  });
  it('keeps summary and reply in a single message when they fit exactly in 4096 characters',async()=>{
    const reply='R'.repeat(1000),summary='☀️ Buen día\n'+'r'.repeat(4096-2-1000-'☀️ Buen día\n'.length);
    expect(`${summary}\n\n${reply}`.length).toBe(4096);
    await openWindow('b1');
    const s={...services(),config:{...config,CONVERSATION_ENABLED:true},assistant:{respond:async()=>reply},summary:{forFirstMessage:async()=>summary}};
    await drain(s);
    expect(sent.map(m=>m.text)).toEqual([`${summary}\n\n${reply}`]);
    expect((await outgoing()).filter(r=>r.origin==='notification')).toEqual([]);
  });
  it('one character over the limit already splits, and nothing is cut',async()=>{
    const reply='R'.repeat(1001),summary='☀️ Buen día\n'+'r'.repeat(4096-2-1000-'☀️ Buen día\n'.length);
    await openWindow('c1');
    const s={...services(),config:{...config,CONVERSATION_ENABLED:true},assistant:{respond:async()=>reply},summary:{forFirstMessage:async()=>summary}};
    await drain(s);
    expect(sent.map(m=>m.text)).toEqual([summary,reply]);
  });
  it('wake endpoint requires the shared secret and only kicks the runner',async()=>{
    const app=Fastify();const kick=vi.fn();registerAutomationWake(app,'s'.repeat(40),kick);
    expect((await app.inject({method:'POST',url:'/internal/automations/wake'})).statusCode).toBe(401);
    expect((await app.inject({method:'POST',url:'/internal/automations/wake',headers:{'x-nexo-wake':'x'.repeat(40)}})).statusCode).toBe(401);
    expect((await app.inject({method:'POST',url:'/internal/automations/wake',headers:{'x-nexo-wake':'s'.repeat(40)}})).statusCode).toBe(202);
    expect(kick).toHaveBeenCalledTimes(1);
  });
  it('formats reminder offsets',()=>{expect(humanBefore([7200,60])).toBe('5 días antes, 1 hora antes');});
});
