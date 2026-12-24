import {readFile,readdir} from 'node:fs/promises';
import assert from 'node:assert/strict';
for(const route of ['','privacy/','terms/','data-deletion/']){const html=await readFile(`dist/${route}index.html`,'utf8');assert.match(html,/<html lang="es">/);assert.match(html,/\/assets\/[^" ]+\.js/);console.log(`OK /${route}`);}
for(const name of await readdir('dist/assets')){const text=await readFile(`dist/assets/${name}`,'utf8');assert.ok(!/postgres(?:ql)?:\/\/|AIza[\w-]{25,}|-----BEGIN .*PRIVATE KEY-----|EAA[\w-]{60,}/.test(text),`Secret pattern in ${name}`);assert.ok(!text.includes('DATABASE_URL='));}
console.log('OK compiled assets: no credential patterns detected');
