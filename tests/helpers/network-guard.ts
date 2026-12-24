import { vi } from 'vitest';
const localFetch=globalThis.fetch;
// Production providers use injected fakes. The only real HTTP permitted by tests
// is their ephemeral loopback server. No environment secrets are loaded here.
vi.stubGlobal('fetch',async(input:RequestInfo|URL,init?:RequestInit)=>{
  const url=new URL(input instanceof Request?input.url:String(input));
  if(url.protocol!=='http:'||!['127.0.0.1','localhost','[::1]'].includes(url.hostname))throw new Error('external_network_forbidden_in_tests');
  return localFetch(input,{...init,redirect:'error'});
});
