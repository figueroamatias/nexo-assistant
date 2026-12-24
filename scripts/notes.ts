import 'dotenv/config';
import { createInterface } from 'node:readline/promises';
import { z } from 'zod';
import { readConfig } from '../src/config.js';
import { assertRuntimeRole,connectDatabase,transactional } from '../src/providers/database.js';
import { createNotes } from '../src/notes/factory.js';

// Uso:
//   npm run notes -- connect <owner> <usuario/repo> <rama> [--root=carpeta] --apply   (token por NOTES_GITHUB_TOKEN o stdin)
//   npm run notes -- review <owner> --apply
//   npm run notes -- disconnect <owner> --apply
async function main() {
  const args=process.argv.slice(2);const [command,owner]=args;
  z.uuid().parse(owner);
  if(!['connect','review','disconnect'].includes(command??'')||!args.includes('--apply'))throw new Error('usage');
  const config=readConfig();if(!config.NOTES_ENABLED)throw new Error('notes_disabled');
  const pool=connectDatabase(config);const db=transactional(pool);
  try {
    await assertRuntimeRole(db);const notes=createNotes(db,config)!;
    if(command==='connect') {
      const [repo,branch]=[args[2],args[3]];const root=args.find(a=>a.startsWith('--root='))?.slice('--root='.length)??'';
      if(!repo||!branch||repo.startsWith('--')||branch.startsWith('--'))throw new Error('usage');
      let token=process.env.NOTES_GITHUB_TOKEN?.trim();
      if(!token){const rl=createInterface({input:process.stdin,output:process.stderr});token=(await rl.question('Token GitHub de grano fino (no se muestra en registros): ')).trim();rl.close();}
      await notes.connect(owner!,{repo,branch,root,token});
      console.log(`Repositorio de notas conectado (${repo}, rama ${branch}). Los cambios externos se siguen desde el commit actual.`);
    } else if(command==='review') {
      const sync=await notes.review(owner!);
      if(sync===undefined)console.log('Seguimiento iniciado desde el commit actual.');
      else {
        for(const c of sync.changes)console.log(`${c.change}\t${c.path}`);
        const extra=`${sync.partial?' (parcial: volvé a ejecutar para seguir)':''}${sync.rewritten?' (historial reescrito: seguimiento reiniciado)':''}`;
        console.log(`Cambios externos detectados: ${sync.changes.length}${extra}. No se envió ningún aviso.`);
      }
    } else {await notes.disconnect(owner!);console.log('Repositorio de notas desconectado. Revocá también el token en GitHub.');}
  } finally {await pool.end();}
}
main().catch(()=>{console.error('No se completó la operación de notas. Revisá configuración, usuario, token (repositorio privado, Contents lectura/escritura), rama y carpeta raíz.');process.exitCode=1;});
