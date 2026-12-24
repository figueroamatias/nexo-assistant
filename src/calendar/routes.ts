import type { FastifyInstance } from 'fastify';
import type { CalendarOAuth } from './oauth.js';

/** Start requires a one-time operator-issued ticket, not a caller-supplied user ID. */
export function registerCalendarOAuth(app:FastifyInstance,oauth:CalendarOAuth) {
  const secure=new URL(oauth.options.redirectUri).protocol==='https:';
  const cookie=(value:string,maxAge:number)=>`nexo_calendar=${value}; Path=/oauth/calendar; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure?'; Secure':''}`;
  app.addHook('onSend',async(request,reply,payload)=>{
    if(request.url.startsWith('/oauth/calendar/'))reply.header('cache-control','no-store').header('referrer-policy','no-referrer').header('x-content-type-options','nosniff');
    return payload;
  });
  app.get('/oauth/calendar/start',async(request,reply)=>{
    try {
      const q=request.query as Record<string,unknown>;if(typeof q.ticket!=='string')return reply.code(400).send({error:'invalid_oauth_request'});
      const result=await oauth.start(q.ticket);
      return reply.header('set-cookie',cookie(result.browser,600)).redirect(result.url);
    }catch{return reply.code(400).send({error:'invalid_or_expired_oauth_request'});}
  });
  app.get('/oauth/calendar/callback',async(request,reply)=>{
    reply.header('set-cookie',cookie('',0));
    try {
      const q=request.query as Record<string,unknown>;
      const browser=request.headers.cookie?.split(';').map(s=>s.trim()).find(s=>s.startsWith('nexo_calendar='))?.slice('nexo_calendar='.length);
      if(typeof q.state!=='string'||!browser)return reply.code(400).send({error:'invalid_oauth_request'});
      await oauth.callback(q.state,browser,typeof q.code==='string'?q.code:undefined,typeof q.error==='string');
      return reply.type('text/plain; charset=utf-8').send('Calendar conectado. Esta autorización permite consultar tu calendario; los cambios requieren confirmación en Nexo Bot.');
    }catch{return reply.code(400).type('text/plain; charset=utf-8').send('No se completó la conexión. Generá un enlace nuevo y volvé a autorizar Calendar.');}
  });
}
