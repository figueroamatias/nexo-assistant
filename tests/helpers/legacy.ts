import type { Queryable } from '../../src/providers/database.js';
export async function historicalFixture(db:Queryable) {
  const event=(await db.query(`INSERT INTO nexo.incoming_events(provider_id,payload,account_id,phone_number_id,processed_text,processed_at)
    VALUES('history','{"from":"123456789","timestamp":"1700000000","type":"text","text":{"body":"unchanged private history"}}','100','200','historical transcription','2023-11-14T22:13:20Z') RETURNING id`)).rows[0]!.id as string;
  const job=(await db.query("INSERT INTO nexo.jobs(event_id,status,attempts) VALUES($1,'done',2) RETURNING id",[event])).rows[0]!.id;
  await db.query("INSERT INTO nexo.technical_traces(job_id,code) VALUES($1,'processed')",[job]);
  const outgoing=(await db.query(`INSERT INTO nexo.outgoing_messages(event_id,account_id,phone_number_id,recipient,body,status,provider_id,attempts)
    VALUES($1,'100','200','123456789','historical reply','accepted','wamid.history',1) RETURNING id`,[event])).rows[0]!.id;
  await db.query(`INSERT INTO nexo.delivery_events(provider_id,status,provider_timestamp,outgoing_id) VALUES('wamid.history','sent','2023-11-14T22:13:20Z',$1)`,[outgoing]);
  await db.query(`INSERT INTO nexo.send_reservations(outgoing_id,attempt,phone_number_id,currency,amount_micros,pricing_source)
    VALUES($1,1,'200','USD',10,'https://developers.facebook.com/docs/whatsapp/pricing/')`,[outgoing]);
  await db.query(`INSERT INTO nexo.send_budgets(phone_number_id,currency,limit_micros,reserved_micros) VALUES('200','USD',100,10)
    ON CONFLICT(phone_number_id,currency) DO UPDATE SET limit_micros=100,reserved_micros=10`);
  const ambiguous=(await db.query("INSERT INTO nexo.incoming_events(provider_id,payload) VALUES('ambiguous','{}') RETURNING id")).rows[0]!.id as string;
  await db.query('INSERT INTO nexo.jobs(event_id) VALUES($1)',[ambiguous]);
  return {event,ambiguous};
}
