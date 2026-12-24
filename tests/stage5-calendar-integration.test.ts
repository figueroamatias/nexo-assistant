import { expect,it,vi } from 'vitest';
import { buildApp } from '../src/routes/app.js';
import { readConfig } from '../src/config.js';
import { EventRepository } from '../src/repositories/events.js';
import type { Database } from '../src/providers/database.js';
import { CalendarOAuth } from '../src/calendar/oauth.js';
import { registerCalendarOAuth } from '../src/calendar/routes.js';

function fixture(enabled:boolean) {
  const config=readConfig({DATABASE_URL:'postgres://localhost/test',CALENDAR_ENABLED:String(enabled),CHANNEL_MODE:'disabled',
    GOOGLE_CALENDAR_CLIENT_ID:'fake-client',GOOGLE_CALENDAR_CLIENT_SECRET:'fake-secret',
    GOOGLE_CALENDAR_REDIRECT_URI:'https://your-service.onrender.com/oauth/calendar/callback',GOOGLE_CALENDAR_ENCRYPTION_KEY:Buffer.alloc(32,3).toString('base64')});
  const db:Database={query:vi.fn(async()=>({rows:[]})),transaction:async fn=>fn(db)};
  const app=buildApp(config,new EventRepository(db),false);
  const oauth=new CalendarOAuth(db,{clientId:config.GOOGLE_CALENDAR_CLIENT_ID!,clientSecret:config.GOOGLE_CALENDAR_CLIENT_SECRET!,redirectUri:config.GOOGLE_CALENDAR_REDIRECT_URI!,encryptionKey:config.GOOGLE_CALENDAR_ENCRYPTION_KEY!});
  if(config.CALENDAR_ENABLED)registerCalendarOAuth(app,oauth);
  return {app,oauth,db};
}
it('registers HTTPS OAuth with secure cookies, preserves disabled Meta and renders callback in UTF-8',async()=>{
  const {app,oauth}=fixture(true);
  vi.spyOn(oauth,'start').mockResolvedValue({url:'https://accounts.google.com/o/oauth2/v2/auth?state=fake',browser:'fake-browser-cookie'});
  vi.spyOn(oauth,'callback').mockResolvedValue();
  try {
    expect((await app.inject({url:'/health'})).statusCode).toBe(200);
    expect((await app.inject({url:'/ready'})).statusCode).toBe(200);
    const start=await app.inject({url:'/oauth/calendar/start?ticket=fake-ticket'});
    expect(start.statusCode).toBe(302);expect(start.headers['set-cookie']).toContain('; Secure');expect(start.headers['set-cookie']).toContain('HttpOnly');
    const response=await app.inject({url:'/oauth/calendar/callback?state=fake-state&code=fake-code',headers:{cookie:'nexo_calendar=fake-browser-cookie'}});
    expect(response.statusCode).toBe(200);expect(response.headers['content-type']).toContain('charset=utf-8');
    expect(response.body).toContain('autorización');expect(response.body).toContain('confirmación');expect(response.body).not.toContain('fake-code');
    expect(response.headers['cache-control']).toBe('no-store');expect(response.headers['referrer-policy']).toBe('no-referrer');
    const meta=await app.inject({method:'POST',url:'/webhooks/meta',payload:{}});expect(meta.statusCode).toBe(503);
  }finally{await app.close();}
});
it('keeps OAuth unavailable when Calendar is disabled and discloses no callback error details',async()=>{
  const disabled=fixture(false);expect((await disabled.app.inject({url:'/oauth/calendar/start?ticket=fake'})).statusCode).toBe(404);await disabled.app.close();
  const {app,oauth}=fixture(true);vi.spyOn(oauth,'callback').mockRejectedValue(new Error('private-provider-detail'));
  try {
    const response=await app.inject({url:'/oauth/calendar/callback?state=fake-state&code=fake-code',headers:{cookie:'nexo_calendar=fake-browser-cookie'}});
    expect(response.statusCode).toBe(400);expect(response.headers['content-type']).toContain('charset=utf-8');
    expect(response.body).not.toContain('private-provider-detail');expect(response.body).not.toContain('fake-code');
  }finally{await app.close();}
});
