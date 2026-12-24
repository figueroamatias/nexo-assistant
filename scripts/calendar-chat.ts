// Optional manual acceptance console. No listener, Meta transport, or scheduler.
import 'dotenv/config';
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline/promises';
import { z } from 'zod';
import { readConfig } from '../src/config.js';
import { connectDatabase,transactional,asUser,assertRuntimeRole } from '../src/providers/database.js';
import { createAssistant } from '../src/assistant/factory.js';

async function main() {
  const [owner,conversation,flag]=process.argv.slice(2);z.uuid().parse(owner);z.uuid().parse(conversation);
  if(flag!=='--real-calendar'||!process.stdin.isTTY)throw new Error('explicit_interactive_acceptance_required');
  const config=readConfig();if(!config.CALENDAR_ENABLED||!config.CONVERSATION_ENABLED||config.CONVERSATION_LLM_PROVIDER!=='gemini')throw new Error('calendar_and_interpreter_required');
  const pool=connectDatabase(config);const db=transactional(pool);const terminal=createInterface({input:process.stdin,output:process.stdout});
  try {
    await assertRuntimeRole(db);
    const row=await asUser(db,owner!,async client=>(await client.query('SELECT identity_id FROM nexo.conversations WHERE owner_id=$1 AND id=$2',[owner,conversation])).rows[0]);
    if(!row)throw new Error('conversation_not_found');
    const ctx={userId:owner!,conversationId:conversation!,identityId:String(row.identity_id)};const assistant=createAssistant(db,config);
    console.log('Consola Calendar REAL. Las consultas usan tu cuenta; las escrituras requieren vista previa y «sí». Salí con /salir.');
    for(;;) {
      const text=await terminal.question('Vos: ');if(text.trim()==='/salir')break;if(!text.trim())continue;
      console.log('Nexo: '+await assistant.respond(ctx,{id:'calendar-console-'+randomUUID(),text,kind:'text',receivedAt:new Date()}));
    }
  } finally {terminal.close();await pool.end();}
}
main().catch(()=>{console.error('La consola no pudo continuar. Revisá configuración, usuario, conversación y permisos.');process.exitCode=1;});
