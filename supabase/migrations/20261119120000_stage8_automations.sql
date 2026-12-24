-- Etapa 8: automatizaciones, recordatorios y límite mensual de Meta.
-- Aditiva. Local hasta que el usuario autorice aplicarla en Supabase remoto. La programación
-- con pg_cron/pg_net vive aparte (supabase/cron/stage8_schedule.sql), porque requiere extensiones.

-- 1. Avisos salientes iniciados por Nexo (recordatorios, correos importantes, avisos de costo).
-- Son mensajes de servicio: solo salen dentro de la ventana de 24 h; si está cerrada quedan bloqueados
-- (no se borran) hasta que el usuario escriba, o vencen.
ALTER TABLE nexo.outgoing_messages ALTER COLUMN event_id DROP NOT NULL;
ALTER TABLE nexo.outgoing_messages
 ADD COLUMN origin text NOT NULL DEFAULT 'reply' CHECK(origin IN ('reply','notification')),
 ADD COLUMN notification_key text CHECK(notification_key ~ '^[a-z]+:[A-Za-z0-9:._@-]{1,180}$'),
 ADD COLUMN expires_at timestamptz;
ALTER TABLE nexo.outgoing_messages ADD CONSTRAINT outgoing_origin_shape CHECK(
 (origin='reply' AND event_id IS NOT NULL AND notification_key IS NULL) OR
 (origin='notification' AND event_id IS NULL AND notification_key IS NOT NULL AND expires_at IS NOT NULL));
CREATE UNIQUE INDEX outgoing_notification_key ON nexo.outgoing_messages(owner_id,notification_key) WHERE notification_key IS NOT NULL;
GRANT SELECT(notification_key,origin) ON nexo.outgoing_messages TO nexo_meter;

-- Encola un aviso para la identidad WhatsApp activa más reciente del usuario. Idempotente por clave.
-- SECURITY INVOKER: con nexo_runtime aplica RLS del dueño; pg_cron lo ejecuta como postgres.
CREATE FUNCTION nexo.enqueue_notification(p_owner uuid,p_key text,p_body text,p_expires timestamptz)
RETURNS uuid LANGUAGE sql SET search_path=pg_catalog AS $$
 WITH target AS (
  SELECT c.owner_id,c.identity_id,c.id AS conversation_id,n.external_account_id,n.external_endpoint_id,i.external_subject
  FROM nexo.conversations c
  JOIN nexo.channel_identities i ON i.owner_id=c.owner_id AND i.id=c.identity_id AND i.status='active'
  JOIN nexo.channel_connections n ON n.id=i.connection_id AND n.status='active' AND n.channel='whatsapp'
  JOIN nexo.users u ON u.id=c.owner_id AND u.status='active'
  WHERE c.owner_id=p_owner
  ORDER BY (SELECT max(e.received_at) FROM nexo.incoming_events e WHERE e.owner_id=c.owner_id AND e.conversation_id=c.id) DESC NULLS LAST,c.id
  LIMIT 1
 ), inserted AS (
  INSERT INTO nexo.outgoing_messages(owner_id,identity_id,conversation_id,account_id,phone_number_id,recipient,body,origin,notification_key,expires_at)
  SELECT owner_id,identity_id,conversation_id,external_account_id,external_endpoint_id,external_subject,left(p_body,4096),'notification',p_key,p_expires
  FROM target WHERE length(p_body)>0 AND p_expires>now()
  ON CONFLICT(owner_id,notification_key) WHERE notification_key IS NOT NULL DO NOTHING RETURNING id
 ) SELECT id FROM inserted UNION ALL SELECT id FROM nexo.outgoing_messages WHERE owner_id=p_owner AND notification_key=p_key LIMIT 1
$$;
REVOKE ALL ON FUNCTION nexo.enqueue_notification(uuid,text,text,timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION nexo.enqueue_notification(uuid,text,text,timestamptz) TO nexo_runtime;

-- 2. Recordatorios del agente (manuales o derivados de los avisos de Calendar) y sus avisos.
CREATE TABLE nexo.reminders (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 owner_id uuid NOT NULL REFERENCES nexo.users(id),
 source text NOT NULL CHECK(source IN ('manual','calendar')),
 source_ref text CHECK(length(source_ref) BETWEEN 1 AND 1100),
 operation_key text CHECK(length(operation_key) BETWEEN 1 AND 200),
 title text NOT NULL CHECK(length(title) BETWEEN 1 AND 300),
 due_at timestamptz NOT NULL,
 status text NOT NULL DEFAULT 'active' CHECK(status IN ('active','cancelled','done')),
 created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(owner_id,id),
 CHECK((source='calendar')=(source_ref IS NOT NULL))
);
CREATE UNIQUE INDEX reminders_calendar_ref ON nexo.reminders(owner_id,source_ref) WHERE source='calendar';
CREATE UNIQUE INDEX reminders_operation ON nexo.reminders(owner_id,operation_key) WHERE operation_key IS NOT NULL;
CREATE INDEX reminders_owner_due ON nexo.reminders(owner_id,status,due_at);
CREATE TABLE nexo.reminder_notifications (
 owner_id uuid NOT NULL REFERENCES nexo.users(id),
 reminder_id uuid NOT NULL,
 minutes_before integer NOT NULL CHECK(minutes_before BETWEEN 0 AND 60480),
 notify_at timestamptz NOT NULL,
 body text NOT NULL CHECK(length(body) BETWEEN 1 AND 1000),
 -- expired: el aviso no salió y el evento ya pasó; se descarta y queda registrado.
 status text NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','queued','cancelled','expired')),
 outgoing_id uuid, queued_at timestamptz,
 PRIMARY KEY(reminder_id,minutes_before),
 FOREIGN KEY(owner_id,reminder_id) REFERENCES nexo.reminders(owner_id,id)
);
CREATE INDEX reminder_notifications_due ON nexo.reminder_notifications(notify_at) WHERE status='pending';

-- Encola los avisos vencidos. Sin argumento (pg_cron, como postgres) recorre a todos los usuarios activos;
-- con nexo_runtime la RLS lo limita al dueño. Idempotente: clave única y FOR UPDATE SKIP LOCKED.
CREATE FUNCTION nexo.enqueue_due_reminders(p_owner uuid DEFAULT NULL)
RETURNS integer LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE r record; queued uuid; total integer:=0;
BEGIN
 FOR r IN SELECT n.owner_id,n.reminder_id,n.minutes_before,n.notify_at,n.body,m.due_at FROM nexo.reminder_notifications n
   JOIN nexo.reminders m ON m.owner_id=n.owner_id AND m.id=n.reminder_id AND m.status='active'
   JOIN nexo.users u ON u.id=n.owner_id AND u.status='active'
   WHERE n.status='pending' AND n.notify_at<=now() AND (p_owner IS NULL OR n.owner_id=p_owner)
   -- Con el servicio suspendido por el límite de Meta, los avisos quedan pendientes hasta la reactivación.
   AND NOT EXISTS(SELECT 1 FROM nexo.meta_owner_periods o JOIN nexo.meta_budget_policy pol ON pol.scope='global'
    WHERE o.owner_id=n.owner_id AND o.period=nexo.meta_period(pol.billing_timezone) AND o.exhausted_at IS NOT NULL)
   ORDER BY n.notify_at FOR UPDATE OF n SKIP LOCKED LIMIT 200
 LOOP
  -- Un aviso vencido que no salió (Render caído, servicio cortado por el límite de Meta) se entrega tarde, marcado
  -- «(aviso atrasado)» al enviarse, mientras el evento no haya pasado (15 minutos de margen, el ciclo del cron).
  -- Si el evento ya pasó se descarta y queda registrado como 'expired'. El mensaje encolado vence con el evento.
  IF r.due_at+interval '15 minutes'<=now() THEN
   UPDATE nexo.reminder_notifications SET status='expired',queued_at=now() WHERE reminder_id=r.reminder_id AND minutes_before=r.minutes_before;
  ELSE
   queued:=nexo.enqueue_notification(r.owner_id,'reminder:'||r.reminder_id||':'||r.minutes_before||':'||extract(epoch FROM r.notify_at)::bigint,r.body,r.due_at+interval '15 minutes');
   UPDATE nexo.reminder_notifications SET status=CASE WHEN queued IS NULL THEN 'cancelled' ELSE 'queued' END,outgoing_id=queued,queued_at=now()
    WHERE reminder_id=r.reminder_id AND minutes_before=r.minutes_before;
  END IF;
  total:=total+1;
 END LOOP;
 UPDATE nexo.reminders m SET status='done',updated_at=now() WHERE m.status='active' AND m.due_at<now()-interval '1 hour'
  AND (p_owner IS NULL OR m.owner_id=p_owner)
  AND NOT EXISTS(SELECT 1 FROM nexo.reminder_notifications n WHERE n.owner_id=m.owner_id AND n.reminder_id=m.id AND n.status='pending');
 RETURN total;
END $$;
REVOKE ALL ON FUNCTION nexo.enqueue_due_reminders(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION nexo.enqueue_due_reminders(uuid) TO nexo_runtime;

-- 3. Tareas periódicas por usuario (Gmail por cuenta, Calendar, notas) con lease para que dos ejecutores no las corran a la vez.
CREATE TABLE nexo.automation_runs (
 owner_id uuid NOT NULL REFERENCES nexo.users(id),
 task text NOT NULL CHECK(task IN ('gmail.personal','gmail.university','calendar','notes')),
 next_run_at timestamptz NOT NULL DEFAULT now(),
 lease_until timestamptz, lease_token uuid,
 last_run_at timestamptz, last_status text CHECK(last_status IN ('ok','failed')),
 last_error text CHECK(last_error ~ '^[a-z0-9_.:]{1,100}$'),
 failures integer NOT NULL DEFAULT 0 CHECK(failures>=0),
 PRIMARY KEY(owner_id,task)
);
ALTER TABLE nexo.assistant_settings ADD COLUMN last_summary_on date;

DO $$ DECLARE t text; BEGIN
 FOREACH t IN ARRAY ARRAY['reminders','reminder_notifications','automation_runs'] LOOP
  EXECUTE format('ALTER TABLE nexo.%I ENABLE ROW LEVEL SECURITY',t);
  EXECUTE format('ALTER TABLE nexo.%I FORCE ROW LEVEL SECURITY',t);
  EXECUTE format('CREATE POLICY runtime_owner ON nexo.%I TO nexo_runtime USING(owner_id::text=current_setting(''nexo.owner_id'',true) AND EXISTS(SELECT 1 FROM nexo.users u WHERE u.id=owner_id AND u.status=''active'')) WITH CHECK(owner_id::text=current_setting(''nexo.owner_id'',true) AND EXISTS(SELECT 1 FROM nexo.users u WHERE u.id=owner_id AND u.status=''active''))',t);
  EXECUTE format('REVOKE ALL ON nexo.%I FROM PUBLIC',t);
  EXECUTE format('GRANT SELECT,INSERT,UPDATE,DELETE ON nexo.%I TO nexo_runtime',t);
 END LOOP;
END $$;

-- Usuarios con algo que automatizar. Solo devuelve IDs; lo demás se lee bajo la RLS del dueño.
GRANT SELECT(owner_id) ON nexo.gmail_connections,nexo.calendar_connections,nexo.notes_connections TO nexo_router;
GRANT SELECT(owner_id,status,notify_at) ON nexo.reminder_notifications TO nexo_router;
CREATE POLICY router_automation_gmail ON nexo.gmail_connections FOR SELECT TO nexo_router USING(true);
CREATE POLICY router_automation_calendar ON nexo.calendar_connections FOR SELECT TO nexo_router USING(true);
CREATE POLICY router_automation_notes ON nexo.notes_connections FOR SELECT TO nexo_router USING(true);
CREATE POLICY router_automation_reminders ON nexo.reminder_notifications FOR SELECT TO nexo_router USING(true);
CREATE FUNCTION nexo.automation_owners()
RETURNS TABLE(owner_id uuid) LANGUAGE sql SECURITY DEFINER STABLE SET search_path=pg_catalog AS $$
 SELECT u.id FROM nexo.users u WHERE u.status='active' AND (
  EXISTS(SELECT 1 FROM nexo.gmail_connections g WHERE g.owner_id=u.id) OR
  EXISTS(SELECT 1 FROM nexo.calendar_connections c WHERE c.owner_id=u.id) OR
  EXISTS(SELECT 1 FROM nexo.notes_connections n WHERE n.owner_id=u.id) OR
  EXISTS(SELECT 1 FROM nexo.reminder_notifications r WHERE r.owner_id=u.id AND r.status='pending' AND r.notify_at<=now()))
 ORDER BY u.id
$$;

-- 4. Límite mensual de Meta. Desde 2026-10-01 Meta cobra los mensajes de servicio después de 1.000 gratis
-- por número y por mes (zona horaria de la cuenta). Dos contadores: mensajes gratis usados y gasto en micros.
CREATE TABLE nexo.meta_budget_policy (
 scope text PRIMARY KEY CHECK(scope='global'),
 billing_timezone text NOT NULL DEFAULT 'America/Argentina/Cordoba',
 currency text NOT NULL DEFAULT 'USD' CHECK(currency ~ '^[A-Z]{3}$'),
 free_service_limit integer NOT NULL DEFAULT 1000 CHECK(free_service_limit>=0),
 free_service_warn integer NOT NULL DEFAULT 900 CHECK(free_service_warn>=0),
 paid_limit_micros bigint NOT NULL DEFAULT 3000000 CHECK(paid_limit_micros>=0),
 paid_warn_micros bigint NOT NULL DEFAULT 2500000 CHECK(paid_warn_micros>=0),
 -- Tarifa verificada por mensaje de servicio pago; NULL = no verificada: se usa la estimación conservadora.
 service_price_micros bigint CHECK(service_price_micros>0),
 unknown_price_micros bigint NOT NULL DEFAULT 100000 CHECK(unknown_price_micros>0),
 price_source text CHECK(price_source ~ '^https://(developers\.facebook\.com|business\.whatsapp\.com)/'),
 admin_owner_id uuid REFERENCES nexo.users(id),
 updated_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO nexo.meta_budget_policy(scope) VALUES('global');
CREATE TABLE nexo.meta_owner_limits (
 owner_id uuid PRIMARY KEY REFERENCES nexo.users(id),
 paid_limit_micros bigint NOT NULL CHECK(paid_limit_micros>=0),
 paid_warn_micros bigint NOT NULL CHECK(paid_warn_micros>=0),
 updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE nexo.meta_periods (
 phone_number_id text NOT NULL, period text NOT NULL CHECK(period ~ '^\d{4}-\d{2}$'),
 free_used integer NOT NULL DEFAULT 0 CHECK(free_used>=0),
 paid_reserved_micros bigint NOT NULL DEFAULT 0 CHECK(paid_reserved_micros>=0),
 paid_confirmed_micros bigint NOT NULL DEFAULT 0 CHECK(paid_confirmed_micros>=0),
 free_warned_at timestamptz,
 PRIMARY KEY(phone_number_id,period)
);
CREATE TABLE nexo.meta_owner_periods (
 owner_id uuid NOT NULL REFERENCES nexo.users(id), period text NOT NULL CHECK(period ~ '^\d{4}-\d{2}$'),
 paid_reserved_micros bigint NOT NULL DEFAULT 0 CHECK(paid_reserved_micros>=0),
 paid_confirmed_micros bigint NOT NULL DEFAULT 0 CHECK(paid_confirmed_micros>=0),
 paid_warned_at timestamptz, exhausted_at timestamptz, final_notice_at timestamptz,
 PRIMARY KEY(owner_id,period)
);
CREATE TABLE nexo.meta_charges (
 outgoing_id uuid NOT NULL, attempt integer NOT NULL CHECK(attempt>0),
 owner_id uuid NOT NULL REFERENCES nexo.users(id), phone_number_id text NOT NULL, period text NOT NULL,
 tier text NOT NULL CHECK(tier IN ('free','paid')),
 amount_micros bigint NOT NULL DEFAULT 0 CHECK(amount_micros>=0),
 status text NOT NULL DEFAULT 'reserved' CHECK(status IN ('reserved','confirmed','released')),
 billable boolean, created_at timestamptz NOT NULL DEFAULT now(), reconciled_at timestamptz,
 PRIMARY KEY(outgoing_id,attempt),
 FOREIGN KEY(owner_id,outgoing_id) REFERENCES nexo.outgoing_messages(owner_id,id)
);
DO $$ DECLARE t text; BEGIN
 FOREACH t IN ARRAY ARRAY['meta_budget_policy','meta_owner_limits','meta_periods','meta_owner_periods','meta_charges'] LOOP
  EXECUTE format('ALTER TABLE nexo.%I ENABLE ROW LEVEL SECURITY',t);
  EXECUTE format('ALTER TABLE nexo.%I FORCE ROW LEVEL SECURITY',t);
  EXECUTE format('REVOKE ALL ON nexo.%I FROM PUBLIC',t);
  EXECUTE format('GRANT SELECT,INSERT,UPDATE,DELETE ON nexo.%I TO nexo_meter',t);
  EXECUTE format('CREATE POLICY meter_all ON nexo.%I TO nexo_meter USING(true) WITH CHECK(true)',t);
 END LOOP;
END $$;
-- Runtime solo lee sus propias filas; los contadores y límites cambian únicamente por las funciones del medidor.
GRANT SELECT ON nexo.meta_owner_limits,nexo.meta_owner_periods,nexo.meta_charges TO nexo_runtime;
CREATE POLICY runtime_read ON nexo.meta_owner_limits FOR SELECT TO nexo_runtime USING(owner_id::text=current_setting('nexo.owner_id',true));
CREATE POLICY runtime_read ON nexo.meta_owner_periods FOR SELECT TO nexo_runtime USING(owner_id::text=current_setting('nexo.owner_id',true));
CREATE POLICY runtime_read ON nexo.meta_charges FOR SELECT TO nexo_runtime USING(owner_id::text=current_setting('nexo.owner_id',true));
GRANT SELECT(id,owner_id,phone_number_id,provider_id) ON nexo.outgoing_messages TO nexo_meter;
GRANT SELECT(scope,billing_timezone) ON nexo.meta_budget_policy TO nexo_runtime;
CREATE POLICY runtime_timezone ON nexo.meta_budget_policy FOR SELECT TO nexo_runtime USING(true);

CREATE FUNCTION nexo.meta_period(p_tz text,p_at timestamptz DEFAULT now()) RETURNS text
LANGUAGE sql STABLE SET search_path=pg_catalog AS $$ SELECT to_char(p_at AT TIME ZONE p_tz,'YYYY-MM') $$;

-- Reserva antes de cada envío. Devuelve el tramo usado y qué avisos de costo hay que encolar (una sola vez por período).
-- Siempre queda lugar para el aviso final: un mensaje gratis si el tramo gratuito sigue abierto, o su costo si no.
CREATE FUNCTION nexo.reserve_meta_message(p_owner uuid,p_outgoing uuid,p_attempt integer,p_phone text)
RETURNS TABLE(decision text,warn_free boolean,warn_paid boolean,final_notice boolean,period text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
#variable_conflict use_column
DECLARE pol nexo.meta_budget_policy; g nexo.meta_periods; o nexo.meta_owner_periods; lim nexo.meta_owner_limits;
 key text; terminal boolean; warning boolean; crossing boolean; prev nexo.meta_charges; price bigint; olimit bigint; owarn bigint; keep bigint; p text;
BEGIN
 IF p_owner IS NULL OR p_owner::text IS DISTINCT FROM current_setting('nexo.owner_id',true) OR p_attempt IS NULL OR p_attempt<=0
  OR NOT EXISTS(SELECT 1 FROM nexo.users WHERE id=p_owner AND status='active') THEN
  RAISE EXCEPTION 'meta_reservation_denied' USING ERRCODE='42501';
 END IF;
 SELECT notification_key INTO key FROM nexo.outgoing_messages WHERE id=p_outgoing AND owner_id=p_owner AND phone_number_id=p_phone;
 IF NOT FOUND THEN RAISE EXCEPTION 'meta_reservation_denied' USING ERRCODE='42501'; END IF;
 SELECT * INTO pol FROM nexo.meta_budget_policy WHERE scope='global';
 IF NOT FOUND THEN RETURN QUERY SELECT 'unconfigured'::text,false,false,false,''::text; RETURN; END IF;
 p:=nexo.meta_period(pol.billing_timezone);
 terminal:=key LIKE 'meta:final:%';
 warning:=key LIKE 'meta:freewarn:%' OR key LIKE 'meta:paidwarn:%';
 SELECT * INTO prev FROM nexo.meta_charges WHERE outgoing_id=p_outgoing AND attempt=p_attempt;
 IF FOUND THEN RETURN QUERY SELECT prev.tier,false,false,false,prev.period; RETURN; END IF;
 -- Orden de bloqueo fijo: global y después usuario.
 INSERT INTO nexo.meta_periods(phone_number_id,period) VALUES(p_phone,p) ON CONFLICT DO NOTHING;
 SELECT * INTO g FROM nexo.meta_periods WHERE phone_number_id=p_phone AND meta_periods.period=p FOR UPDATE;
 INSERT INTO nexo.meta_owner_periods(owner_id,period) VALUES(p_owner,p) ON CONFLICT DO NOTHING;
 SELECT * INTO o FROM nexo.meta_owner_periods WHERE owner_id=p_owner AND meta_owner_periods.period=p FOR UPDATE;
 IF o.exhausted_at IS NOT NULL AND NOT terminal THEN
  UPDATE nexo.meta_owner_periods SET final_notice_at=coalesce(final_notice_at,now()) WHERE owner_id=p_owner AND meta_owner_periods.period=p;
  RETURN QUERY SELECT 'exhausted'::text,false,false,o.final_notice_at IS NULL,p; RETURN;
 END IF;
 -- Un mensaje normal deja lugar para el aviso final y, si cruza el umbral, también para el aviso que lo anuncia.
 crossing:=NOT terminal AND NOT warning AND g.free_warned_at IS NULL AND g.free_used+1>=pol.free_service_warn;
 IF g.free_used+1+(CASE WHEN terminal THEN 0 ELSE 1 END)+(CASE WHEN crossing THEN 1 ELSE 0 END)<=pol.free_service_limit THEN
  UPDATE nexo.meta_periods SET free_used=free_used+1,free_warned_at=CASE WHEN crossing THEN now() ELSE free_warned_at END
   WHERE phone_number_id=p_phone AND meta_periods.period=p;
  INSERT INTO nexo.meta_charges(outgoing_id,attempt,owner_id,phone_number_id,period,tier) VALUES(p_outgoing,p_attempt,p_owner,p_phone,p,'free');
  RETURN QUERY SELECT 'free'::text,crossing,false,false,p; RETURN;
 END IF;
 price:=coalesce(pol.service_price_micros,pol.unknown_price_micros);
 SELECT * INTO lim FROM nexo.meta_owner_limits WHERE owner_id=p_owner;
 olimit:=least(coalesce(lim.paid_limit_micros,pol.paid_limit_micros),pol.paid_limit_micros);
 owarn:=least(coalesce(lim.paid_warn_micros,pol.paid_warn_micros),olimit);
 -- Lo que se guarda para el aviso final: nada si el tramo gratuito todavía lo cubre.
 keep:=CASE WHEN terminal OR g.free_used<pol.free_service_limit THEN 0 ELSE price END;
 crossing:=NOT terminal AND NOT warning AND o.paid_warned_at IS NULL AND o.paid_reserved_micros+o.paid_confirmed_micros+price>=owarn;
 keep:=keep+CASE WHEN crossing THEN price ELSE 0 END;
 IF g.paid_reserved_micros+g.paid_confirmed_micros+price+keep>pol.paid_limit_micros
  OR o.paid_reserved_micros+o.paid_confirmed_micros+price+keep>olimit THEN
  UPDATE nexo.meta_owner_periods SET exhausted_at=coalesce(exhausted_at,now()),final_notice_at=coalesce(final_notice_at,now())
   WHERE owner_id=p_owner AND meta_owner_periods.period=p;
  RETURN QUERY SELECT 'exhausted'::text,false,false,(o.final_notice_at IS NULL AND NOT terminal),p; RETURN;
 END IF;
 UPDATE nexo.meta_periods SET paid_reserved_micros=paid_reserved_micros+price WHERE phone_number_id=p_phone AND meta_periods.period=p;
 UPDATE nexo.meta_owner_periods SET paid_reserved_micros=paid_reserved_micros+price,
  paid_warned_at=CASE WHEN crossing THEN now() ELSE paid_warned_at END
  WHERE owner_id=p_owner AND meta_owner_periods.period=p;
 INSERT INTO nexo.meta_charges(outgoing_id,attempt,owner_id,phone_number_id,period,tier,amount_micros) VALUES(p_outgoing,p_attempt,p_owner,p_phone,p,'paid',price);
 RETURN QUERY SELECT 'paid'::text,false,crossing,false,p;
END $$;

-- Reconciliación con los webhooks de estado (pricing.billable). Conservadora: nunca devuelve un mensaje gratis
-- ya contado; un pago solo se libera si Meta informa que no fue cobrable o que falló. Sin webhook queda reservado.
-- Un webhook atrasado se imputa al período de su cargo, no al actual.
CREATE FUNCTION nexo.reconcile_meta_charge(p_owner uuid,p_outgoing uuid,p_billable boolean,p_failed boolean)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE c nexo.meta_charges; pol nexo.meta_budget_policy; price bigint;
BEGIN
 IF p_owner IS NULL OR p_owner::text IS DISTINCT FROM current_setting('nexo.owner_id',true) THEN
  RAISE EXCEPTION 'meta_reconciliation_denied' USING ERRCODE='42501';
 END IF;
 SELECT * INTO c FROM nexo.meta_charges WHERE outgoing_id=p_outgoing AND owner_id=p_owner AND status='reserved' ORDER BY attempt DESC LIMIT 1 FOR UPDATE;
 IF NOT FOUND OR (p_billable IS NULL AND NOT p_failed) THEN RETURN; END IF;
 PERFORM 1 FROM nexo.meta_periods WHERE phone_number_id=c.phone_number_id AND period=c.period FOR UPDATE;
 PERFORM 1 FROM nexo.meta_owner_periods WHERE owner_id=c.owner_id AND period=c.period FOR UPDATE;
 IF c.tier='paid' AND (p_billable IS DISTINCT FROM true) THEN
  UPDATE nexo.meta_periods SET paid_reserved_micros=greatest(0,paid_reserved_micros-c.amount_micros),
   free_used=free_used+CASE WHEN p_billable=false THEN 1 ELSE 0 END WHERE phone_number_id=c.phone_number_id AND period=c.period;
  UPDATE nexo.meta_owner_periods SET paid_reserved_micros=greatest(0,paid_reserved_micros-c.amount_micros) WHERE owner_id=c.owner_id AND period=c.period;
  UPDATE nexo.meta_charges SET status='released',billable=p_billable,reconciled_at=now() WHERE outgoing_id=c.outgoing_id AND attempt=c.attempt;
 ELSIF c.tier='paid' THEN
  UPDATE nexo.meta_periods SET paid_reserved_micros=greatest(0,paid_reserved_micros-c.amount_micros),paid_confirmed_micros=paid_confirmed_micros+c.amount_micros
   WHERE phone_number_id=c.phone_number_id AND period=c.period;
  UPDATE nexo.meta_owner_periods SET paid_reserved_micros=greatest(0,paid_reserved_micros-c.amount_micros),paid_confirmed_micros=paid_confirmed_micros+c.amount_micros
   WHERE owner_id=c.owner_id AND period=c.period;
  UPDATE nexo.meta_charges SET status='confirmed',billable=true,reconciled_at=now() WHERE outgoing_id=c.outgoing_id AND attempt=c.attempt;
 ELSIF p_billable THEN
  -- Contado como gratis pero Meta lo cobró: se suma su costo y, si pasa el límite, se corta.
  SELECT * INTO pol FROM nexo.meta_budget_policy WHERE scope='global';
  price:=coalesce(pol.service_price_micros,pol.unknown_price_micros);
  UPDATE nexo.meta_periods SET paid_confirmed_micros=paid_confirmed_micros+price WHERE phone_number_id=c.phone_number_id AND period=c.period;
  UPDATE nexo.meta_owner_periods SET paid_confirmed_micros=paid_confirmed_micros+price,
   exhausted_at=CASE WHEN paid_reserved_micros+paid_confirmed_micros+price>=pol.paid_limit_micros THEN coalesce(exhausted_at,now()) ELSE exhausted_at END
   WHERE owner_id=c.owner_id AND period=c.period;
  UPDATE nexo.meta_charges SET status='confirmed',billable=true,amount_micros=price,reconciled_at=now() WHERE outgoing_id=c.outgoing_id AND attempt=c.attempt;
 ELSE
  UPDATE nexo.meta_charges SET status='confirmed',billable=p_billable,reconciled_at=now() WHERE outgoing_id=c.outgoing_id AND attempt=c.attempt;
 END IF;
END $$;

-- Corte: marca el período del usuario como agotado. Devuelve true solo la primera vez (aviso final único).
CREATE FUNCTION nexo.meta_exhaust(p_owner uuid) RETURNS TABLE(final_notice boolean,period text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
#variable_conflict use_column
DECLARE pol nexo.meta_budget_policy; o nexo.meta_owner_periods; p text;
BEGIN
 IF p_owner IS NULL OR p_owner::text IS DISTINCT FROM current_setting('nexo.owner_id',true)
  OR NOT EXISTS(SELECT 1 FROM nexo.users WHERE id=p_owner AND status='active') THEN
  RAISE EXCEPTION 'meta_exhaust_denied' USING ERRCODE='42501';
 END IF;
 SELECT * INTO pol FROM nexo.meta_budget_policy WHERE scope='global';
 p:=nexo.meta_period(pol.billing_timezone);
 INSERT INTO nexo.meta_owner_periods(owner_id,period) VALUES(p_owner,p) ON CONFLICT DO NOTHING;
 SELECT * INTO o FROM nexo.meta_owner_periods WHERE owner_id=p_owner AND meta_owner_periods.period=p FOR UPDATE;
 UPDATE nexo.meta_owner_periods SET exhausted_at=coalesce(exhausted_at,now()),final_notice_at=coalesce(final_notice_at,now())
  WHERE owner_id=p_owner AND meta_owner_periods.period=p;
 RETURN QUERY SELECT o.final_notice_at IS NULL,p;
END $$;

-- Estado del período actual para el usuario (consulta conversacional) y si el servicio está suspendido.
CREATE FUNCTION nexo.meta_budget_status(p_owner uuid)
RETURNS TABLE(period text,currency text,free_used integer,free_limit integer,paid_micros bigint,paid_limit_micros bigint,
 paid_warn_micros bigint,price_micros bigint,price_verified boolean,exhausted boolean,is_admin boolean)
LANGUAGE plpgsql SECURITY DEFINER STABLE SET search_path=pg_catalog AS $$
#variable_conflict use_column
DECLARE pol nexo.meta_budget_policy; p text; lim nexo.meta_owner_limits;
BEGIN
 IF p_owner IS NULL OR p_owner::text IS DISTINCT FROM current_setting('nexo.owner_id',true) THEN
  RAISE EXCEPTION 'meta_status_denied' USING ERRCODE='42501';
 END IF;
 SELECT * INTO pol FROM nexo.meta_budget_policy WHERE scope='global';
 p:=nexo.meta_period(pol.billing_timezone);
 SELECT * INTO lim FROM nexo.meta_owner_limits WHERE owner_id=p_owner;
 RETURN QUERY SELECT p,pol.currency,
  coalesce((SELECT max(g.free_used) FROM nexo.meta_periods g WHERE g.period=p),0)::integer,pol.free_service_limit,
  coalesce((SELECT o.paid_reserved_micros+o.paid_confirmed_micros FROM nexo.meta_owner_periods o WHERE o.owner_id=p_owner AND o.period=p),0)::bigint,
  least(coalesce(lim.paid_limit_micros,pol.paid_limit_micros),pol.paid_limit_micros),
  least(coalesce(lim.paid_warn_micros,pol.paid_warn_micros),pol.paid_limit_micros),
  coalesce(pol.service_price_micros,pol.unknown_price_micros),pol.service_price_micros IS NOT NULL,
  coalesce((SELECT o.exhausted_at IS NOT NULL FROM nexo.meta_owner_periods o WHERE o.owner_id=p_owner AND o.period=p),false),
  pol.admin_owner_id IS NOT DISTINCT FROM p_owner;
END $$;

-- Cambio conversacional del límite, solo después de la confirmación del motor. El usuario cambia su propio límite
-- (nunca por encima del global); el administrador designado cambia el global y la tarifa.
CREATE FUNCTION nexo.update_meta_limits(p_owner uuid,p_limit bigint,p_warn bigint,p_price bigint)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE pol nexo.meta_budget_policy;
BEGIN
 IF p_owner IS NULL OR p_owner::text IS DISTINCT FROM current_setting('nexo.owner_id',true)
  OR NOT EXISTS(SELECT 1 FROM nexo.users WHERE id=p_owner AND status='active')
  OR (p_limit IS NOT NULL AND p_limit<0) OR (p_warn IS NOT NULL AND p_warn<0) OR (p_price IS NOT NULL AND p_price<=0) THEN
  RAISE EXCEPTION 'meta_update_denied' USING ERRCODE='42501';
 END IF;
 SELECT * INTO pol FROM nexo.meta_budget_policy WHERE scope='global' FOR UPDATE;
 IF pol.admin_owner_id IS NOT DISTINCT FROM p_owner THEN
  UPDATE nexo.meta_budget_policy SET paid_limit_micros=coalesce(p_limit,paid_limit_micros),
   paid_warn_micros=least(coalesce(p_warn,paid_warn_micros),coalesce(p_limit,paid_limit_micros)),
   service_price_micros=coalesce(p_price,service_price_micros),updated_at=now() WHERE scope='global';
  DELETE FROM nexo.meta_owner_limits WHERE owner_id=p_owner;
 ELSE
  IF p_price IS NOT NULL OR p_limit>pol.paid_limit_micros THEN RAISE EXCEPTION 'meta_update_denied' USING ERRCODE='42501'; END IF;
  INSERT INTO nexo.meta_owner_limits(owner_id,paid_limit_micros,paid_warn_micros)
   VALUES(p_owner,coalesce(p_limit,pol.paid_limit_micros),least(coalesce(p_warn,pol.paid_warn_micros),coalesce(p_limit,pol.paid_limit_micros)))
   ON CONFLICT(owner_id) DO UPDATE SET paid_limit_micros=coalesce(p_limit,nexo.meta_owner_limits.paid_limit_micros),
    paid_warn_micros=least(coalesce(p_warn,nexo.meta_owner_limits.paid_warn_micros),coalesce(p_limit,nexo.meta_owner_limits.paid_limit_micros)),updated_at=now();
 END IF;
 -- Subir el límite dentro del mes reactiva el servicio; el aviso final no se repite.
 UPDATE nexo.meta_owner_periods SET exhausted_at=NULL WHERE owner_id=p_owner AND period=nexo.meta_period(pol.billing_timezone);
END $$;

DO $$ DECLARE executor name := current_user; f text; BEGIN
 EXECUTE format('GRANT nexo_meter TO %I',executor);
 EXECUTE format('GRANT nexo_router TO %I',executor);
 GRANT CREATE ON SCHEMA nexo TO nexo_meter,nexo_router;
 FOREACH f IN ARRAY ARRAY['nexo.reserve_meta_message(uuid,uuid,integer,text)','nexo.reconcile_meta_charge(uuid,uuid,boolean,boolean)',
   'nexo.meta_budget_status(uuid)','nexo.update_meta_limits(uuid,bigint,bigint,bigint)','nexo.meta_exhaust(uuid)'] LOOP
  EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC',f);
  EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO nexo_runtime',f);
  EXECUTE format('ALTER FUNCTION %s OWNER TO nexo_meter',f);
 END LOOP;
 GRANT EXECUTE ON FUNCTION nexo.meta_period(text,timestamptz) TO nexo_runtime,nexo_meter;
 REVOKE ALL ON FUNCTION nexo.automation_owners() FROM PUBLIC;
 GRANT EXECUTE ON FUNCTION nexo.automation_owners() TO nexo_runtime;
 ALTER FUNCTION nexo.automation_owners() OWNER TO nexo_router;
 REVOKE CREATE ON SCHEMA nexo FROM nexo_meter,nexo_router;
 EXECUTE format('REVOKE nexo_meter FROM %I',executor);
 EXECUTE format('REVOKE nexo_router FROM %I',executor);
END $$;
GRANT SELECT ON nexo.users TO nexo_meter;
COMMENT ON TABLE nexo.meta_budget_policy IS 'Límite mensual de Meta. Un tope en código no garantiza la factura: Meta no ofrece tope de gasto configurable; sin medio de pago deja de entregar mensajes cobrables.';
-- Última consulta manual de cambios externos («¿qué cambió en mis notas?»): el sondeo horario avanza el cursor,
-- así que la consulta muestra también lo detectado automáticamente desde la última vez que el usuario preguntó.
ALTER TABLE nexo.notes_connections ADD COLUMN reviewed_at timestamptz;

-- Pasada de pg_cron: por cada usuario, encola sus avisos vencidos con el rol restringido y la RLS del dueño
-- (no depende de que el rol del cron omita la RLS). El llamador debe ser miembro de nexo_runtime.
CREATE FUNCTION nexo.automation_cron_queue() RETURNS integer LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE o record; total integer:=0;
BEGIN
 FOR o IN SELECT owner_id FROM nexo.automation_owners() LOOP
  PERFORM set_config('nexo.owner_id',o.owner_id::text,true);
  EXECUTE 'SET LOCAL ROLE nexo_runtime';
  total:=total+nexo.enqueue_due_reminders(o.owner_id);
  EXECUTE 'RESET ROLE';
 END LOOP;
 PERFORM set_config('nexo.owner_id','',true);
 RETURN total;
END $$;
REVOKE ALL ON FUNCTION nexo.automation_cron_queue() FROM PUBLIC;
-- Solo encola avisos ya confirmados, bajo la RLS de cada dueño; el rol del cron lo hereda por ser miembro de nexo_runtime.
GRANT EXECUTE ON FUNCTION nexo.automation_cron_queue() TO nexo_runtime;
-- ¿Hay trabajo para Render? Solo booleano; no devuelve datos. Un mensaje bloqueado por la ventana de 24 h no despierta.
GRANT SELECT(owner_id,next_run_at,lease_until) ON nexo.automation_runs TO nexo_router;
CREATE POLICY router_automation_runs ON nexo.automation_runs FOR SELECT TO nexo_router USING(true);
CREATE FUNCTION nexo.wake_needed() RETURNS boolean LANGUAGE sql SECURITY DEFINER STABLE SET search_path=pg_catalog AS $$
 SELECT EXISTS(SELECT 1 FROM nexo.outgoing_messages o JOIN nexo.users u ON u.id=o.owner_id AND u.status='active' WHERE o.status='pending' AND o.available_at<=now())
  OR EXISTS(SELECT 1 FROM nexo.jobs j JOIN nexo.users u ON u.id=j.owner_id AND u.status='active' WHERE j.status='pending' AND j.available_at<=now())
  OR EXISTS(SELECT 1 FROM nexo.automation_runs r JOIN nexo.users u ON u.id=r.owner_id AND u.status='active'
   WHERE r.next_run_at<=now() AND (r.lease_until IS NULL OR r.lease_until<now()))
$$;
DO $$ DECLARE executor name := current_user; BEGIN
 EXECUTE format('GRANT nexo_router TO %I',executor);
 GRANT CREATE ON SCHEMA nexo TO nexo_router;
 REVOKE ALL ON FUNCTION nexo.wake_needed() FROM PUBLIC;
 GRANT EXECUTE ON FUNCTION nexo.wake_needed() TO nexo_runtime;
 ALTER FUNCTION nexo.wake_needed() OWNER TO nexo_router;
 REVOKE CREATE ON SCHEMA nexo FROM nexo_router;
 EXECUTE format('REVOKE nexo_router FROM %I',executor);
END $$;
