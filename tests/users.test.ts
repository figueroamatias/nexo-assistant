import { beforeEach,afterEach,it,expect,vi } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { migrate,seed,adapter,ownerA,connection } from './helpers/database.js';
import { UserAdministration } from '../src/services/users.js';
import { EventRepository } from '../src/repositories/events.js';
import { readConfig } from '../src/config.js';
import { tick } from '../src/tasks/worker.js';
let db:PGlite;let admin:UserAdministration;
const input=()=>({displayName:'Invited',connectionId:connection,subject:'111111111',expiresAt:new Date(Date.now()+3600000).toISOString()});
beforeEach(async()=>{db=new PGlite();await migrate(db);await seed(db);admin=new UserAdministration(adapter(db));});
afterEach(async()=>{await db.close();});
it('admits exactly one owner from an invitation, stores only a hash and requires administrative proof',async()=>{
  const invitation=await admin.invite(input());
  expect(invitation.token).toHaveLength(43);
  expect(JSON.stringify((await db.query('select * from nexo.invitations')).rows)).not.toContain(invitation.token);
  await expect(admin.accept(invitation.token,'')).rejects.toThrow('invalid_invitation_proof');
  const accepted=await admin.accept(invitation.token,'operator-verification-test');
  await expect(admin.accept(invitation.token,'operator-verification-test')).rejects.toThrow('invitation_unavailable');
  expect((await db.query('select owner_id,external_subject from nexo.channel_identities where owner_id=$1',[accepted.ownerId])).rows).toEqual([{owner_id:accepted.ownerId,external_subject:'111111111'}]);
  expect((await db.query('select transcription_enabled from nexo.assistant_settings where owner_id=$1',[accepted.ownerId])).rows).toEqual([{transcription_enabled:false}]);
  expect((await db.query('select * from nexo.usage_budgets where owner_id=$1',[accepted.ownerId])).rows).toEqual([]);
});
it('rejects revoked and expired invitations and rolls back conflicting identities without consuming invitation',async()=>{
  const revoked=await admin.invite(input());await admin.revoke(revoked.id);
  await expect(admin.accept(revoked.token,'test')).rejects.toThrow('invitation_unavailable');
  const expired=await admin.invite(input());
  await db.query("UPDATE nexo.invitations SET expires_at=now()-interval '1 second' WHERE id=$1",[expired.id]);
  await expect(admin.accept(expired.token,'test')).rejects.toThrow('invitation_unavailable');
  const conflicting=await admin.invite({...input(),subject:'123456789'});
  await expect(admin.accept(conflicting.token,'test')).rejects.toThrow();
  expect((await db.query('select status from nexo.invitations where id=$1',[conflicting.id])).rows).toEqual([{status:'pending'}]);
  expect((await db.query('select * from nexo.users')).rows).toHaveLength(2);
});
it('denies invitation, lifecycle and limit administration to the runtime role',async()=>{
  await db.exec('SET ROLE nexo_runtime');
  try {
    await expect(admin.invite(input())).rejects.toThrow('operator_required');
    await expect(admin.deactivate(ownerA)).rejects.toThrow('operator_required');
    await expect(admin.setBudget(ownerA,'transcription_calls','calls',99)).rejects.toThrow('operator_required');
    await expect(db.query('select * from nexo.invitations')).rejects.toThrow();
  } finally {await db.exec('RESET ROLE');}
});
it('deactivates without deleting messages, prevents new claims and effects, and retains audit evidence',async()=>{
  const root=new EventRepository(adapter(db));
  await root.accept([{id:'queued',accountId:'100',phoneId:'200',payload:{id:'queued',from:'123456789',type:'text',text:{body:'private'},timestamp:String(Math.floor(Date.now()/1000))}}]);
  const job=await root.forUser(ownerA).claim();await admin.deactivate(ownerA);
  await expect(root.forUser(ownerA).processed(job!.id,job!.lease_token,'stolen','stolen')).rejects.toThrow('user_unavailable');
  const config=readConfig({CHANNEL_MODE:'local',DATABASE_URL:'postgres://test:test@localhost/test'});
  const services={config,transport:{sendText:vi.fn(),downloadAudio:vi.fn()},transcriber:{transcribe:vi.fn()}};
  await tick(root,services);
  expect(services.transport.sendText).not.toHaveBeenCalled();expect(services.transport.downloadAudio).not.toHaveBeenCalled();
  expect((await db.query('select * from nexo.incoming_events')).rows).toHaveLength(1);
  expect((await db.query('select * from nexo.jobs')).rows).toHaveLength(1);
  expect((await db.query("select action from nexo.audit_events where subject_user_id=$1",[ownerA])).rows).toEqual([{action:'user_deactivated'}]);
});
it('operator can lower limits without resetting allocated balances and request logical deletion only',async()=>{
  await db.query("UPDATE nexo.usage_budgets SET allocated_amount=3 WHERE owner_id=$1 AND metric='transcription_calls'",[ownerA]);
  await admin.setBudget(ownerA,'transcription_calls','calls',0);
  expect((await db.query("select limit_amount,allocated_amount from nexo.usage_budgets where owner_id=$1 AND metric='transcription_calls'",[ownerA])).rows).toEqual([{limit_amount:0,allocated_amount:3}]);
  await admin.deactivate(ownerA,true);
  expect((await db.query('select status from nexo.users where id=$1',[ownerA])).rows).toEqual([{status:'deletion_pending'}]);
});
