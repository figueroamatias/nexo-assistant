import pg from 'pg';
import { readFileSync } from 'node:fs';
import type { Config } from '../config.js';
export interface Queryable { query(sql: string, values?: unknown[]): Promise<{rows: Record<string, unknown>[]}> }
export interface Database extends Queryable { transaction<T>(fn:(client:Queryable)=>Promise<T>):Promise<T> }
export function transactional(pool:pg.Pool):Database {
  return {query:(sql,values)=>pool.query(sql,values),transaction:async fn=>{
    const client=await pool.connect();
    try {await client.query('BEGIN');const result=await fn(client);await client.query('COMMIT');return result;}
    catch(error) {await client.query('ROLLBACK');throw error;} finally {client.release();}
  }};
}
export async function asUser<T>(db:Database,ownerId:string,fn:(client:Queryable)=>Promise<T>) {
  if(!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(ownerId))throw new Error('invalid_user_context');
  return db.transaction(async client=>{
    await client.query("SELECT set_config('nexo.owner_id',$1,true)",[ownerId]);
    const active=await client.query("SELECT id FROM nexo.users WHERE id=$1 AND status='active'",[ownerId]);
    if(active.rows.length!==1)throw new Error('user_unavailable');
    return fn(client);
  });
}
export async function assertRuntimeRole(db:Queryable) {
  const result=await db.query(`SELECT current_user,session_user,
    (SELECT rolsuper OR rolbypassrls FROM pg_roles WHERE rolname=current_user) AS privileged,
    (SELECT rolsuper OR rolbypassrls FROM pg_roles WHERE rolname=session_user) AS privileged_login,
    pg_has_role(current_user,'nexo_runtime','member') AS runtime,
    (pg_has_role(session_user,'nexo_operator','member') OR pg_has_role(session_user,'nexo_migrator','member')
      OR pg_has_role(session_user,'nexo_router','member') OR pg_has_role(session_user,'nexo_meter','member')) AS elevated,
    EXISTS(SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname='nexo' AND pg_has_role(session_user,c.relowner,'member')) AS owns_data`);
  const role=result.rows[0];
  if(!role||role.privileged||role.privileged_login||!role.runtime||role.elevated||role.owns_data)throw new Error('restricted_runtime_role_required');
}
export function connectDatabase(config: Config) {
  const url = new URL(config.DATABASE_URL);
  const local = ['localhost','127.0.0.1','[::1]'].includes(url.hostname);
  for (const key of ['sslmode','sslcert','sslkey','sslrootcert']) url.searchParams.delete(key);
  return new pg.Pool({ connectionString: url.toString(), max: 5, connectionTimeoutMillis: 5000,
    statement_timeout: 5000, ssl: local ? false : {rejectUnauthorized:true,
      ...(config.DATABASE_CA_FILE ? {ca:readFileSync(config.DATABASE_CA_FILE,'utf8')} : {})} });
}
