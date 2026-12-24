import { z } from 'zod';
import { ProviderError,readJson,retryAfterSeconds } from './errors.js';

const numeric=z.number().int().min(0).max(2147483647);
const graphError=z.object({error:z.object({code:numeric,error_subcode:numeric.optional(),is_transient:z.boolean().optional()})});
// Conservative overrides: auth, permissions and invalid configuration must never
// turn into a retry loop, even if a response also claims to be transient.
const operatorRequired=new Set([10,100,102,190,200,131005,131008,131009,131030,131031,131042,133010]);
export async function graphFailure(response:Response,operation:'send'|'media_metadata'|'media_download') {
  let graph:ProviderError['graph'];
  try {
    const parsed=graphError.safeParse(await readJson(response));
    if(parsed.success)graph={code:parsed.data.error.code,subcode:parsed.data.error.error_subcode,transient:parsed.data.error.is_transient};
  } catch { /* Malformed/oversized errors never expose response text. */ }
  const wait=retryAfterSeconds(response);
  const permanent=response.status===401||response.status===403||!!graph&&operatorRequired.has(graph.code);
  // A failed POST can have taken effect before a 5xx was generated. An error flag
  // alone is not proof of non-delivery: preserve unknown and await correlation.
  if(operation==='send'&&response.status>=500)return new ProviderError('meta_send_unknown',false,true,0,graph);
  const retryable=!permanent&&(response.status===429||response.status>=500||
    response.status===400&&graph?.transient===true||operation==='media_download'&&response.status===404);
  const code=operation==='send'?(retryable?(response.status===429?'meta_rate_limit':'meta_send_transient'):'meta_send_rejected'):
    `${operation}_failed`;
  return new ProviderError(code,retryable,false,retryable?wait:0,graph);
}
