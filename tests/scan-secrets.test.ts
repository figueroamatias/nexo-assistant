import { describe,expect,it } from 'vitest';
import { scanText } from '../scripts/scan-secrets.js';

// Synthetic samples built at runtime, so this file itself never contains a literal secret.
const r=(n:number,alphabet='abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789')=>Array.from({length:n},(_,i)=>alphabet[(i*7+3)%alphabet.length]).join('');
const samples:Array<[string,string]>=[
  ['google_api_key',`key: AIza${r(35)}`],
  ['google_oauth_client_secret',`GOCSPX-${r(28)}`],
  ['meta_access_token',`token EAA${r(80)}`],
  ['github_token',`ghp_${r(36)}`],
  ['github_fine_grained_token',`github_pat_${r(70)}`],
  ['render_api_key',`rnd_${r(30)}`],
  ['supabase_access_token',`sbp_${r(40,'0123456789abcdef')}`],
  ['postgres_uri_with_password',`DATABASE_URL=${'postgres'}ql://nexo_render_runtime:${r(16)}@aws-0.pooler.supabase.com:5432/postgres`],
  ['private_key_pem',`-----BEGIN RSA ${'PRIVATE'} KEY-----`],
  ['jwt',`eyJ${r(20)}.eyJ${r(30)}.${r(40)}`],
  ['secret_assignment',`AUTOMATION_WAKE_SECRET=${r(43)}`],
];

describe('secret scanner',()=>{
  for(const [type,line] of samples) it(`detects ${type} and never returns the value`,()=>{
    const found=scanText(`antes\n${line}\ndespués`,'muestra.txt');
    expect(found).toEqual([{source:'muestra.txt',line:2,type}]);
    expect(JSON.stringify(found)).not.toContain(line.slice(-12));
  });
  // Review of T-026: cases the first version missed.
  const missed:Array<[string,string]>=[
    ['postgres_uri_with_password',`${'POSTGRES'}://user:${r(12)}@db.example.net:5432/x`],
    ['postgres_uri_with_password',`${'postgres'}://user:${r(12)}@localhost.example.net:5432/x`],
    ['postgres_uri_with_password',`${'postgres'}://user:${r(12)}@127.0.0.1.example.net/x`],
    ['postgres_uri_with_password',`${'postgres'}://user:${r(8)}@localhost@db.example.net/x`],
    ['secret_assignment',`"GOOGLE_CALENDAR_ENCRYPTION_KEY": "${r(64,'0123456789abcdef')}"`],
    ['secret_assignment',`APP_KEY=${r(44,'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/')}`],
    ['secret_assignment',`notesCryptoKey: '${r(43)}'`],
    ['secret_assignment',`token_key=${r(32)}`],
  ];
  for(const [type,line] of missed) it(`detects ${type}: ${line.replace(/[:=].*/,'…')}`,()=>{
    expect(scanText(line,'x').map(f=>f.type)).toEqual([type]);
  });
  it('ignores self-described test values (synthetic, fake, never…) in assignments',()=>{
    expect(scanText(`const token = 'synthetic_webhook_${r(24)}';\nMETA_ACCESS_TOKEN=synthetic_dotenv_secret_never_load`,'t.ts')).toEqual([]);
  });
  it('ignores the prefixes that documentation mentions and variable names without values',()=>{
    const doc=['Busca `AIza`, `EAA`, `ghp_`/`github_pat_`, `rnd_`, URI `postgres://usuario:clave@`.',
      'AUTOMATION_WAKE_SECRET (32+ caracteres)','GEMINI_API_KEY=','DATABASE_URL=postgresql://localhost:5432/nexo',`${'postgres'}://synthetic:${r(12)}@127.0.0.1:1/unused`,'NOTES_ENCRYPTION_KEY=change-me'].join('\n');
    expect(scanText(doc,'doc.md')).toEqual([]);
  });
});
