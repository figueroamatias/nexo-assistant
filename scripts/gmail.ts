import 'dotenv/config';
import { z } from 'zod';
import { readConfig } from '../src/config.js';
import { assertRuntimeRole,connectDatabase,transactional } from '../src/providers/database.js';
import { asUser } from '../src/providers/database.js';
import { senderHash } from '../src/gmail/service.js';
import { createGmail } from '../src/gmail/factory.js';
import type { GmailAccount } from '../src/gmail/oauth.js';

async function main() {
  const args=process.argv.slice(2);const [command,owner,account]=args;const prefer=command==='prefer';
  const [email,preference]=prefer?[args[3],args[4]]:[];const flag=args[prefer?5:3];
  z.uuid().parse(owner);
  if(!['connect','disconnect','review','prefer'].includes(command??'')||!['personal','university'].includes(account??'')||flag!=='--apply'||(prefer&&(!email||email.length>320||!/^[^\s@<>]+@[^\s@<>]+$/.test(email)||!['always','never','clear'].includes(preference??''))))throw new Error('usage');
  const config=readConfig();if(!config.GMAIL_ENABLED)throw new Error('gmail_disabled');
  const pool=connectDatabase(config);const db=transactional(pool);
  try {
    await assertRuntimeRole(db);const gmail=createGmail(db,config)!;const slot=account as GmailAccount;
    if(command==='connect') {
      const ticket=await gmail.oauth.issueTicket(owner!,slot);
      const url=new URL('/oauth/gmail/start',config.GOOGLE_GMAIL_REDIRECT_URI!);url.searchParams.set('ticket',ticket);
      console.log('Abrí este enlace privado en el navegador (vence en 10 minutos; no lo compartas):\n'+url);
    } else if(command==='disconnect') {await gmail.oauth.revoke(owner!,slot);console.log('Cuenta Gmail desconectada.');}
    else if(prefer) {
      const hash=senderHash(email!);
      await asUser(db,owner!,c=>preference==='clear'
        ?c.query('DELETE FROM nexo.gmail_sender_preferences WHERE owner_id=$1 AND account=$2 AND sender_hash=$3',[owner,account,hash])
        :c.query('INSERT INTO nexo.gmail_sender_preferences(owner_id,account,sender_hash,preference) VALUES($1,$2,$3,$4) ON CONFLICT(owner_id,account,sender_hash) DO UPDATE SET preference=excluded.preference,updated_at=now()',[owner,account,hash,preference]));
      console.log('Preferencia de remitente guardada.');
    }
    else {const {alerts,mode}=await gmail.reviewImportant(owner!,slot);for(const alert of alerts)console.log(`De: ${alert.sender} | Asunto: ${alert.subject}`);console.log(`Revisión por ${mode==='cursor'?'cursor (historial)':'búsqueda de respaldo'}. Avisos preparados: ${alerts.length}. No se enviaron.`);}
  } finally {await pool.end();}
}
main().catch(()=>{console.error('No se completó la operación de Gmail. Revisá configuración, usuario, permisos y conexión.');process.exitCode=1;});
