import 'dotenv/config';
import { z } from 'zod';
import { readConfig } from '../src/config.js';
import { assertRuntimeRole,connectDatabase,transactional,asUser } from '../src/providers/database.js';
import { createCalendar } from '../src/calendar/factory.js';

/** No OAuth token is printed. The one-time connection link is a private capability. */
async function main() {
  const [command,owner,flag]=process.argv.slice(2);z.uuid().parse(owner);
  if(!['connect','disconnect','sync'].includes(command??'')||flag!=='--apply')throw new Error('usage');
  const config=readConfig();if(!config.CALENDAR_ENABLED)throw new Error('calendar_disabled');
  const pool=connectDatabase(config);const db=transactional(pool);
  try {
    await assertRuntimeRole(db);const calendar=createCalendar(db,config)!;
    if(command==='connect') {
      const ticket=await calendar.oauth.issueTicket(owner!);const url=new URL('/oauth/calendar/start',config.GOOGLE_CALENDAR_REDIRECT_URI!);url.searchParams.set('ticket',ticket);
      console.log('Abrí este enlace privado en tu navegador (vence en 10 minutos; no lo compartas):\n'+url.toString());
    } else if(command==='disconnect') {await calendar.oauth.revoke(owner!);console.log('Calendar desconectado y autorización revocada.');}
    else {
      const text=await asUser(db,owner!,client=>calendar.query(client,{userId:owner!,identityId:'',conversationId:''},{type:'calendar.sync',fields:{}}));console.log(text);
    }
  } finally {await pool.end();}
}
main().catch(()=>{console.error('No se completó la operación de Calendar. Revisá configuración, usuario, permisos y conexión.');process.exitCode=1;});
