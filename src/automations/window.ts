import type { Queryable } from '../providers/database.js';

/** End of the current WhatsApp customer-service window, without exposing identities or message content. */
export async function whatsappWindow(client:Queryable,owner:string,at:Date=new Date()):Promise<Date|undefined> {
  const row=(await client.query(`WITH target AS (
    SELECT c.id FROM nexo.conversations c
    JOIN nexo.channel_identities i ON i.id=c.identity_id AND i.owner_id=c.owner_id AND i.status='active'
    JOIN nexo.channel_connections n ON n.id=i.connection_id AND n.status='active' AND n.channel='whatsapp'
    WHERE c.owner_id=$1 ORDER BY (
      SELECT max(e.received_at) FROM nexo.incoming_events e WHERE e.owner_id=c.owner_id AND e.conversation_id=c.id
    ) DESC NULLS LAST,c.id LIMIT 1
  ) SELECT max(to_timestamp((e.payload->>'timestamp')::double precision)+interval '24 hours') expires_at
  FROM nexo.incoming_events e JOIN target t ON t.id=e.conversation_id
  WHERE e.owner_id=$1 AND e.payload->>'timestamp' ~ '^[0-9]{1,12}$'
    AND to_timestamp((e.payload->>'timestamp')::double precision)>$2::timestamptz-interval '24 hours'
    AND to_timestamp((e.payload->>'timestamp')::double precision)<=$2::timestamptz`,[owner,at])).rows[0];
  return row?.expires_at?new Date(String(row.expires_at)):undefined;
}
