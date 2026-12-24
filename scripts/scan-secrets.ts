// Secret scanner (stage 9, T-026). Prints only file, line and type — never the matched value.
// Usage: npm run scan:secrets -- [--history <repo>]... [--tree <dir>]...
//   --tree <dir>: files of that directory that Git would track (tracked + untracked, not ignored) or, outside Git, every file.
//   --history <repo>: every added line in `git log -p --all` of that repository.
// Without arguments it scans this repository's tree and history.
import { execFileSync } from 'node:child_process';
import { existsSync,readFileSync,readdirSync,statSync } from 'node:fs';
import { join,relative } from 'node:path';
import { fileURLToPath } from 'node:url';

export interface Finding {source:string;line:number;type:string}
// Minimum lengths keep the prefixes that documentation mentions («AIza», «ghp_») from being reported.
const patterns:Array<[string,RegExp]>=[
  ['google_api_key',/AIza[0-9A-Za-z_-]{35}/],
  ['google_oauth_client_secret',/GOCSPX-[0-9A-Za-z_-]{24,}/],
  ['meta_access_token',/EAA[0-9A-Za-z]{60,}/],
  ['github_token',/\b(?:ghp|gho|ghu|ghs|ghr)_[0-9A-Za-z]{36,}/],
  ['github_fine_grained_token',/github_pat_[0-9A-Za-z_]{60,}/],
  ['render_api_key',/\brnd_[0-9A-Za-z]{24,}/],
  ['supabase_access_token',/\bsbp_[0-9a-f]{40}\b/],
  // Only a database on exactly localhost or 127.0.0.1 (followed by a port, a path or the end) is a local test, not a
  // provider credential; «localhost.otro-dominio.com» or a password that contains «@localhost» are still reported.
  ['postgres_uri_with_password',/postgres(?:ql)?:\/\/[^:\s/@'"]+:[^@\s'"]{6,}@(?!(?:localhost|127\.0\.0\.1)(?:[:/\s'"]|$))/i],
  ['private_key_pem',/-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ['jwt',/\beyJ[0-9A-Za-z_-]{10,}\.eyJ[0-9A-Za-z_-]{10,}\.[0-9A-Za-z_-]{20,}/],
  // A secret-like name in any style (ENV_VAR, camelCase, "json": …) assigned a long random-looking value
  // (env files or configs pasted into docs or notes). Covers 32-byte keys as 64 hex or 44 base64 characters.
  ['secret_assignment',/["']?\b[A-Za-z0-9_]*(?:secret|token|key|password|passwd|credential)s?["']?\s*[=:]\s*["']?(?=[0-9A-Za-z+/_=-]*[0-9])(?=[0-9A-Za-z+/_=-]*[A-Za-z])[0-9A-Za-z+/_=-]{24,}/i],
];
const placeholder=/synthetic|fake|dummy|example|placeholder|changeme|change_me|never|test|fixture|verifier|sample/i;
/** Lines of text that contain a secret, with its type. Values are never returned. */
export function scanText(text:string,source:string):Finding[] {
  const out:Finding[]=[];
  text.split(/\r?\n/).forEach((line,index)=>{
    for(const [type,pattern] of patterns) {
      const match=pattern.exec(line);if(!match)continue;
      // Test fixtures name themselves («synthetic_dotenv_secret_never_load»); a real random key never spells these words.
      if(type==='secret_assignment'&&placeholder.test(match[0].replace(/^[^=:]*[=:]/,'')))continue;
      out.push({source,line:index+1,type});break;
    }
  });
  return out;
}
const binary=/\.(png|jpe?g|gif|webp|ico|pdf|zip|7z|gz|tgz|woff2?|ttf|eot|mp3|mp4|ogg|wasm|sqlite|db|lockb)$/i;
function treeFiles(dir:string):string[] {
  try {
    const list=execFileSync('git',['-C',dir,'ls-files','--cached','--others','--exclude-standard','-z'],{encoding:'utf8',maxBuffer:1<<28});
    return list.split('\0').filter(Boolean).map(f=>join(dir,f));
  } catch {
    const walk=(d:string):string[]=>readdirSync(d).flatMap(n=>{const p=join(d,n);if(n==='.git'||n==='node_modules')return [];return statSync(p).isDirectory()?walk(p):[p];});
    return walk(dir);
  }
}
export function scanTree(dir:string):{files:number;findings:Finding[]} {
  const files=treeFiles(dir).filter(f=>!binary.test(f)&&existsSync(f)&&statSync(f).isFile()&&statSync(f).size<5_000_000);
  return {files:files.length,findings:files.flatMap(f=>scanText(readFileSync(f,'utf8'),relative(dir,f).replace(/\\/g,'/')))};
}
export function scanHistory(repo:string):{commits:number;findings:Finding[]} {
  const log=execFileSync('git',['-C',repo,'log','-p','--all','--no-color','--format=@@commit %h','--unified=0'],{encoding:'utf8',maxBuffer:1<<30});
  const findings:Finding[]=[];let commit='',file='',commits=0;
  for(const line of log.split(/\r?\n/)) {
    if(line.startsWith('@@commit ')){commit=line.slice(9);commits++;continue;}
    if(line.startsWith('+++ '))file=line.replace(/^\+\+\+ (b\/)?/,'');
    else if(line.startsWith('+')&&!binary.test(file))for(const f of scanText(line.slice(1),`${commit}:${file}`))findings.push({...f,line:0});
  }
  return {commits,findings};
}

if(process.argv[1]&&fileURLToPath(import.meta.url)===process.argv[1]) {
  const args=process.argv.slice(2);const trees:string[]=[],histories:string[]=[];
  for(let i=0;i<args.length;i+=2){if(args[i]==='--tree')trees.push(args[i+1]!);else if(args[i]==='--history')histories.push(args[i+1]!);}
  if(!trees.length&&!histories.length){trees.push(process.cwd());histories.push(process.cwd());}
  let total=0;
  for(const dir of trees){const r=scanTree(dir);total+=r.findings.length;console.log(`árbol ${dir}: ${r.files} archivos, ${r.findings.length} hallazgos`);for(const f of r.findings)console.log(`  ${f.source}:${f.line} ${f.type}`);}
  for(const repo of histories){const r=scanHistory(repo);total+=r.findings.length;console.log(`historial ${repo}: ${r.commits} commits, ${r.findings.length} hallazgos`);for(const f of r.findings)console.log(`  ${f.source} ${f.type}`);}
  console.log(`total: ${total} hallazgos`);
  process.exitCode=total?1:0;
}
