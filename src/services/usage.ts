import { asUser,type Database,type Queryable } from '../providers/database.js';
export class UsageDenied extends Error {constructor(readonly outgoingId:unknown) {super('usage_limit_exhausted');}}
export async function reserveUsage(client:Queryable,owner:string,key:string,attempt:number,metric:string,unit:string,quantity:number) {
  const result=await client.query('SELECT nexo.reserve_usage($1,$2,$3,$4,$5,$6) AS allowed',[owner,key,attempt,metric,unit,quantity]);
  return result.rows[0]?.allowed===true;
}
export class UsageService {
  constructor(private db:Database,private owner:string) {}
  reserve(key:string,attempt:number,metric:'transcription_calls'|'whatsapp_cost',unit:string,quantity:number) {
    if(!Number.isSafeInteger(quantity)||quantity<=0)throw new Error('invalid_usage');
    return asUser(this.db,this.owner,client=>reserveUsage(client,this.owner,key,attempt,metric,unit,quantity));
  }
  async outcome(key:string,attempt:number,metric:string,outcome:'confirmed'|'uncertain') {
    await asUser(this.db,this.owner,client=>client.query(`UPDATE nexo.usage_reservations SET outcome=$5
      WHERE owner_id=$1 AND operation_key=$2 AND attempt=$3 AND metric=$4`,[this.owner,key,attempt,metric,outcome]));
  }
  report() {return asUser(this.db,this.owner,async client=>({
    budgets:(await client.query('SELECT metric,unit,limit_amount,allocated_amount FROM nexo.usage_budgets WHERE owner_id=$1',[this.owner])).rows,
    usage:(await client.query(`SELECT metric,unit,outcome,count(*)::int AS attempts,sum(quantity)::text AS quantity
      FROM nexo.usage_reservations WHERE owner_id=$1 GROUP BY metric,unit,outcome`,[this.owner])).rows,
    messages:(await client.query(`SELECT (SELECT count(*)::int FROM nexo.incoming_events WHERE owner_id=$1) AS incoming,
      (SELECT count(*)::int FROM nexo.outgoing_messages WHERE owner_id=$1) AS outgoing,
      (SELECT count(*)::int FROM nexo.jobs WHERE owner_id=$1 AND status='failed') AS failed_jobs`,[this.owner])).rows[0],
  }));}
}
