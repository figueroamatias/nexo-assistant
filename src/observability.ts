import type { Database,Queryable } from './providers/database.js';
import { safeErrorCode } from './logging.js';

const num=(v:unknown)=>Number.isFinite(Number(v))?Number(v):0;
const iso=(v:unknown)=>v===null||v===undefined?null:(v instanceof Date?v:new Date(String(v))).toISOString();
const state=(v:unknown,allowed:string[])=>allowed.includes(String(v))?String(v):'unknown';
async function exists(client:Queryable,relation:string) {return !!(await client.query('SELECT to_regclass($1) present',[relation])).rows[0]?.present;}
/** Explicit projections only. No owner, address, message, URL, response body, header or provider payload leaves this report. */
export async function stage9Diagnostics(db:Database) {
  return db.transaction(async client=>{
    await client.query('SET TRANSACTION READ ONLY');
    const cronPresent=await exists(client,'cron.job_run_details')&&await exists(client,'cron.job');
    const cron=cronPresent?(await client.query(`SELECT d.start_time,d.end_time,d.status FROM cron.job_run_details d
      JOIN cron.job j ON j.jobid=d.jobid WHERE j.jobname='nexo-automation-tick' ORDER BY d.runid DESC LIMIT 12`)).rows.map(r=>({
        started:iso(r.start_time),ended:iso(r.end_time),status:state(r.status,['succeeded','failed','running','starting','connecting','sending'])})):[];
    const netPresent=await exists(client,'net._http_response');
    // pg_net does not persist the request URL in its response table. These are aggregate transport observations,
    // not proof that a specific wake succeeded; cron + Render's wake endpoint log are needed to correlate.
    const wakes=netPresent?(await client.query(`SELECT status_code,timed_out,created FROM net._http_response ORDER BY id DESC LIMIT 12`)).rows.map(r=>({
      at:iso(r.created),status:num(r.status_code),timed_out:r.timed_out===true})):[];
    const notifications=(await client.query(`SELECT status,count(*)::int count FROM nexo.outgoing_messages
      WHERE origin='notification' GROUP BY status ORDER BY status`)).rows.map(r=>({status:state(r.status,['pending','sending','accepted','blocked','failed','unknown']),count:num(r.count)}));
    const monthly=(await client.query(`SELECT p.period,sum(p.free_used)::text free_used,
      sum(p.paid_reserved_micros)::text reserved,sum(p.paid_confirmed_micros)::text confirmed
      FROM nexo.meta_periods p WHERE p.period=(SELECT nexo.meta_period(billing_timezone) FROM nexo.meta_budget_policy WHERE scope='global') GROUP BY p.period`)).rows.map(r=>({
        period:String(r.period),free_used:num(r.free_used),reserved_usd:num(r.reserved)/1e6,confirmed_usd:num(r.confirmed)/1e6,
        conservative_usd:(num(r.reserved)+num(r.confirmed))/1e6}));
    const gemini=(await client.query(`SELECT metric,outcome,sum(quantity)::text quantity FROM nexo.usage_reservations
      WHERE metric IN ('llm_tokens','transcription_calls') AND created_at>=date_trunc('month',now()) GROUP BY metric,outcome ORDER BY metric,outcome`)).rows.map(r=>({
      metric:state(r.metric,['llm_tokens','transcription_calls']),outcome:state(r.outcome,['reserved','confirmed','uncertain']),quantity:num(r.quantity)}));
    const hourly=(await client.query(`SELECT task,last_status,last_success_at,last_failure_at,last_error,failures,
      next_run_at,lease_until>now() leased FROM nexo.automation_runs ORDER BY task,next_run_at`)).rows.map(r=>({
        task:state(r.task,['gmail.personal','gmail.university','calendar','notes']),status:state(r.last_status,['ok','failed']),
        last_success:iso(r.last_success_at),last_failure:iso(r.last_failure_at),last_error:r.last_error===null?null:safeErrorCode(r.last_error),
        failures:num(r.failures),next_run:iso(r.next_run_at),leased:r.leased===true}));
    return {scope:'rows visible to the diagnostic database role; no owner identifiers',
      cron:{available:cronPresent,runs:cron},wakes:{available:netPresent,scope:'recent pg_net responses, shared transport; correlate with cron and Render',responses:wakes},
      notifications,monthly,gemini:{kind:'reserved token allowance, not measured Gemini tokens or billing',monthly:gemini},hourly};
  });
}
