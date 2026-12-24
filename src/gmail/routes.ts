import type { FastifyInstance } from 'fastify';
import type { GmailOAuth } from './oauth.js';

export function registerGmailOAuth(app:FastifyInstance,oauth:GmailOAuth) {
  const secure=new URL(oauth.options.redirectUri).protocol==='https:';
  const cookie=(value:string,maxAge:number)=>`nexo_gmail=${value}; Path=/oauth/gmail; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure?'; Secure':''}`;
  app.addHook('onSend',async(request,reply,payload)=>{
    if(request.url.startsWith('/oauth/gmail/'))reply.header('cache-control','no-store').header('referrer-policy','no-referrer').header('x-content-type-options','nosniff');
    return payload;
  });
  app.get('/oauth/gmail/start',async(request,reply)=>{
    try {const q=request.query as Record<string,unknown>;if(typeof q.ticket!=='string')return reply.code(400).send({error:'invalid_oauth_request'});
      const result=await oauth.start(q.ticket);return reply.header('set-cookie',cookie(result.browser,600)).redirect(result.url);
    }catch{return reply.code(400).send({error:'invalid_or_expired_oauth_request'});}
  });
  app.get('/oauth/gmail/callback',async(request,reply)=>{
    reply.header('set-cookie',cookie('',0));
    try {const q=request.query as Record<string,unknown>;
      const browser=request.headers.cookie?.split(';').map(s=>s.trim()).find(s=>s.startsWith('nexo_gmail='))?.slice('nexo_gmail='.length);
      if(typeof q.state!=='string'||!browser)return reply.code(400).send({error:'invalid_oauth_request'});
      await oauth.callback(q.state,browser,typeof q.code==='string'?q.code:undefined,typeof q.error==='string');
      return reply.type('text/plain; charset=utf-8').send('Cuenta Gmail conectada. Los envíos de la cuenta personal requieren confirmación en Nexo Bot.');
    }catch{return reply.code(400).type('text/plain; charset=utf-8').send('No se completó la conexión de Gmail. Generá un enlace nuevo.');}
  });
}
