-- Change the default only; preserve every user's existing explicit preference.
ALTER TABLE nexo.assistant_settings ALTER COLUMN timezone SET DEFAULT 'America/Argentina/Cordoba';

-- Runtime cannot create budgets, change limits/keys, or reset allocated balances.
REVOKE ALL ON nexo.send_budgets FROM nexo_runtime;
GRANT SELECT,UPDATE(reserved_micros) ON nexo.send_budgets TO nexo_meter;
CREATE POLICY meter_transport_budget ON nexo.send_budgets TO nexo_meter USING(true) WITH CHECK(true);
GRANT SELECT,INSERT ON nexo.send_reservations TO nexo_meter;
CREATE POLICY meter_transport_reservations ON nexo.send_reservations TO nexo_meter USING(true) WITH CHECK(true);
GRANT SELECT(id,owner_id,phone_number_id,kind,status,attempts) ON nexo.outgoing_messages TO nexo_meter;
CREATE POLICY meter_transport_outgoing ON nexo.outgoing_messages FOR SELECT TO nexo_meter USING(true);
GRANT SELECT,INSERT(phone_number_id,currency,limit_micros),UPDATE(limit_micros) ON nexo.send_budgets TO nexo_operator;
CREATE POLICY operator_transport_budget ON nexo.send_budgets TO nexo_operator USING(true) WITH CHECK(true);

CREATE FUNCTION nexo.reserve_transport_budget(p_owner uuid,p_outgoing uuid,p_attempt integer,p_phone text,
 p_currency text,p_amount bigint,p_runtime_cap bigint,p_pricing_source text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE budget nexo.send_budgets; previous nexo.send_reservations;
BEGIN
 IF p_owner IS NULL OR p_owner::text IS DISTINCT FROM current_setting('nexo.owner_id',true)
 OR p_amount IS NULL OR p_amount<=0 OR p_runtime_cap IS NULL OR p_runtime_cap<0 OR p_attempt IS NULL OR p_attempt<=0
 OR p_pricing_source IS NULL OR length(p_pricing_source)=0
 OR NOT EXISTS(SELECT 1 FROM nexo.users WHERE id=p_owner AND status='active') THEN
  RAISE EXCEPTION 'transport_reservation_denied' USING ERRCODE='42501';
 END IF;
 IF NOT EXISTS(SELECT 1 FROM nexo.outgoing_messages WHERE id=p_outgoing AND owner_id=p_owner
   AND phone_number_id=p_phone AND kind='service' AND status IN ('pending','blocked') AND attempts+1=p_attempt) THEN
  RETURN false;
 END IF;
 SELECT * INTO budget FROM nexo.send_budgets WHERE phone_number_id=p_phone AND currency=p_currency FOR UPDATE;
 IF NOT FOUND THEN RETURN false; END IF;
 SELECT * INTO previous FROM nexo.send_reservations WHERE outgoing_id=p_outgoing AND attempt=p_attempt;
 IF FOUND THEN RETURN previous.owner_id=p_owner AND previous.phone_number_id=p_phone
   AND previous.currency=p_currency AND previous.amount_micros=p_amount; END IF;
 IF p_amount>LEAST(budget.limit_micros,p_runtime_cap)-budget.reserved_micros THEN RETURN false; END IF;
 UPDATE nexo.send_budgets SET reserved_micros=reserved_micros+p_amount
   WHERE phone_number_id=p_phone AND currency=p_currency;
 INSERT INTO nexo.send_reservations(owner_id,outgoing_id,attempt,phone_number_id,currency,amount_micros,pricing_source)
   VALUES(p_owner,p_outgoing,p_attempt,p_phone,p_currency,p_amount,p_pricing_source);
 RETURN true;
END $$;

DO $$ DECLARE executor name := current_user; BEGIN
 IF (SELECT proowner FROM pg_proc WHERE oid='nexo.reserve_transport_budget(uuid,uuid,integer,text,text,bigint,bigint,text)'::regprocedure)<>current_user::regrole THEN
  RAISE EXCEPTION 'migration_executor_must_own_function';
 END IF;
 IF has_schema_privilege('nexo_meter','nexo','CREATE') THEN
  RAISE EXCEPTION 'unexpected_persistent_meter_create_privilege';
 END IF;
 EXECUTE format('GRANT nexo_meter TO %I',executor);
 GRANT CREATE ON SCHEMA nexo TO nexo_meter;
 REVOKE ALL ON FUNCTION nexo.reserve_transport_budget(uuid,uuid,integer,text,text,bigint,bigint,text) FROM PUBLIC;
 GRANT EXECUTE ON FUNCTION nexo.reserve_transport_budget(uuid,uuid,integer,text,text,bigint,bigint,text) TO nexo_runtime;
 ALTER FUNCTION nexo.reserve_transport_budget(uuid,uuid,integer,text,text,bigint,bigint,text) OWNER TO nexo_meter;
 REVOKE CREATE ON SCHEMA nexo FROM nexo_meter;
 EXECUTE format('REVOKE nexo_meter FROM %I',executor);
END $$;
