// Intentionally separate from backend startup. No public administration endpoint.
import { readFileSync } from 'node:fs';
import { z } from 'zod';
import { readConfig } from '../src/config.js';
import { connectDatabase,transactional } from '../src/providers/database.js';
import { UserAdministration } from '../src/services/users.js';
const plan=z.discriminatedUnion('action',[
  z.object({action:z.literal('invite'),displayName:z.string(),connectionId:z.uuid(),subject:z.string(),expiresAt:z.string()}).strict(),
  z.object({action:z.literal('accept'),token:z.string(),verificationReference:z.string()}).strict(),
  z.object({action:z.literal('revoke'),invitationId:z.uuid()}).strict(),
  z.object({action:z.literal('deactivate'),ownerId:z.uuid(),deletionRequested:z.boolean().default(false)}).strict(),
  z.object({action:z.literal('budget'),ownerId:z.uuid().nullable(),metric:z.enum(['whatsapp_cost','transcription_calls','llm_tokens']),unit:z.string(),limit:z.number()}).strict(),
  z.object({action:z.literal('global-usage')}).strict(),
  z.object({action:z.literal('transport-budget'),phoneNumberId:z.string(),currency:z.string(),limitMicros:z.number()}).strict(),
]);
async function main() {
  const file=process.argv[2];if(!file||!process.argv.includes('--apply'))throw new Error('usage: admin <private-plan.json> --apply');
  const input=plan.safeParse(JSON.parse(readFileSync(file,'utf8')));if(!input.success)throw new Error('invalid_admin_plan');
  const url=process.env.NEXO_ADMIN_DATABASE_URL;if(!url)throw new Error('explicit_admin_database_required');
  if(!['localhost','127.0.0.1','[::1]'].includes(new URL(url).hostname))throw new Error('remote_administration_requires_separate_review');
  const pool=connectDatabase(readConfig({DATABASE_URL:url}));
  try {
    const admin=new UserAdministration(transactional(pool));const v=input.data;
    let result:unknown={status:'ok'};
    switch(v.action) {
      case 'invite': {const {action:_,...request}=v;void _;result=await admin.invite(request);break;}
      case 'accept':result=await admin.accept(v.token,v.verificationReference);break;
      case 'revoke':await admin.revoke(v.invitationId);break;
      case 'deactivate':await admin.deactivate(v.ownerId,v.deletionRequested);break;
      case 'budget':await admin.setBudget(v.ownerId,v.metric,v.unit,v.limit);break;
      case 'global-usage':result=await admin.globalUsage();break;
      case 'transport-budget':await admin.setTransportBudget(v.phoneNumberId,v.currency,v.limitMicros);break;
    }
    // Invitation token appears only in this explicitly requested local output, once.
    console.log(JSON.stringify(result));
  } finally {await pool.end();}
}
main().catch(()=>{console.error('Administrative operation rejected; inspect the private plan, target and role locally.');process.exitCode=1;});
