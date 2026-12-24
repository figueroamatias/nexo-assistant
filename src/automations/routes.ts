import { createHash,timingSafeEqual } from 'node:crypto';
import type { FastifyInstance } from 'fastify';

/**
 * Wake-up endpoint for Supabase pg_cron (pg_net). Render's free instance sleeps; Supabase calls this only when
 * there is pending work. It returns no data and only starts one coalesced pass of the runner.
 */
export function registerAutomationWake(app:FastifyInstance,secret:string,kick:()=>void) {
  const expected=createHash('sha256').update(secret).digest();
  app.post('/internal/automations/wake',async(request,reply)=>{
    const header=request.headers['x-nexo-wake'];
    const given=createHash('sha256').update(typeof header==='string'?header:'').digest();
    if(typeof header!=='string'||!timingSafeEqual(given,expected)) {
      app.log.warn({code:'automation_wake',status:401},'Automation wake');
      return reply.code(401).send({error:'unauthorized'});
    }
    app.log.info({code:'automation_wake',status:202},'Automation wake');
    kick();
    return reply.code(202).send({status:'accepted'});
  });
}
