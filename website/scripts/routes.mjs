import { readFile, mkdir, writeFile } from 'node:fs/promises';
const html=await readFile('dist/index.html','utf8');
const routes={privacy:'Privacidad — Nexo Bot',terms:'Términos — Nexo Bot','data-deletion':'Eliminación de datos — Nexo Bot'};
for(const [route,title] of Object.entries(routes)){await mkdir(`dist/${route}`,{recursive:true});await writeFile(`dist/${route}/index.html`,html.replace(/<title>.*?<\/title>/,`<title>${title}</title>`));}
await writeFile('dist/404.html',html.replace(/<title>.*?<\/title>/,'<title>Página no encontrada — Nexo Bot</title>'));
