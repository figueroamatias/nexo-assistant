import 'dotenv/config';
import { messageProcessingEnabled,readConfig } from './config.js';
import { connectDatabase, transactional, assertRuntimeRole } from './providers/database.js';
import { EventRepository } from './repositories/events.js';
import { buildApp } from './routes/app.js';
import { tick } from './tasks/worker.js';
import { CloudApi } from './providers/whatsapp.js';
import { GeminiTranscriber } from './providers/transcription.js';
import { createAssistant } from './assistant/factory.js';
import { createCalendar } from './calendar/factory.js';
import { registerCalendarOAuth } from './calendar/routes.js';
import { createGmail } from './gmail/factory.js';
import { registerGmailOAuth } from './gmail/routes.js';
import { createNotes } from './notes/factory.js';
import { setTimeout as sleep } from 'node:timers/promises';
import { RemindersService } from './reminders/service.js';
import { AutomationRunner } from './automations/runner.js';
import { DailySummary } from './automations/summary.js';
import { registerAutomationWake } from './automations/routes.js';
async function main() {
  const config=readConfig(); const db=connectDatabase(config);
  const repo=new EventRepository(transactional(db)); const app=buildApp(config,repo);
  const calendar=createCalendar(repo.db,config);
  if(calendar)registerCalendarOAuth(app,calendar.oauth);
  const gmail=createGmail(repo.db,config);
  if(gmail)registerGmailOAuth(app,gmail.oauth);
  const notes=createNotes(repo.db,config);
  const reminders=config.AUTOMATIONS_ENABLED?new RemindersService(repo.db):undefined;
  const summary=config.CONVERSATION_ENABLED?new DailySummary(repo.db,{calendar,reminders}):undefined;
  const services={config,transport:new CloudApi(config),transcriber:new GeminiTranscriber(config),
    ...(config.CONVERSATION_ENABLED?{assistant:createAssistant(repo.db,config,calendar,gmail,notes,reminders),summary}:{})};
  const runner=config.AUTOMATIONS_ENABLED?new AutomationRunner(repo.db,{gmail,calendar,notes,reminders,summary},entry=>app.log.info(entry,'Automation'),
    {failureThreshold:config.AUTOMATION_FAILURE_THRESHOLD,alertsEnabled:config.AUTOMATION_FAILURE_ALERTS_ENABLED,adminOwnerId:config.AUTOMATION_FAILURE_ADMIN_ID}):undefined;
  if(runner&&config.AUTOMATION_WAKE_SECRET)registerAutomationWake(app,config.AUTOMATION_WAKE_SECRET,()=>void runner.kick());
  db.on('error',()=>app.log.error({code:'database_pool_error'},'Database unavailable'));
  let stopping=false;
  await assertRuntimeRole(db);await repo.ready();
  await app.listen({port:config.PORT,host:'0.0.0.0'});
  const worker=messageProcessingEnabled(config)?(async()=>{while(!stopping){
    try {await tick(repo,services);} catch {app.log.warn({code:'worker_retry'},'Worker will retry');}
    await sleep(config.WORKER_POLL_MS);
  }})():Promise.resolve();
  const wakeups=new AbortController();
  // Fallback cadence when Supabase cannot wake the service; each task keeps its own hourly schedule in the database.
  const automations=runner?(async()=>{while(!stopping){await runner.kick();await sleep(config.AUTOMATION_POLL_MS,undefined,{signal:wakeups.signal}).catch(()=>undefined);}})():Promise.resolve();
  const stop=async()=>{if(stopping)return;stopping=true;wakeups.abort();await app.close();await worker;await automations;await db.end();};
  process.once('SIGTERM',()=>void stop());process.once('SIGINT',()=>void stop());
}
main().catch(()=>{process.stderr.write('Startup failed: check configuration and database readiness.\n');process.exit(1);});
