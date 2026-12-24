ALTER TABLE nexo.assistant_settings ADD COLUMN transcription_enabled boolean NOT NULL DEFAULT false;
CREATE TABLE nexo.usage_budgets (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), owner_id uuid REFERENCES nexo.users(id),
 metric text NOT NULL CHECK(metric IN ('whatsapp_cost','transcription_calls')),
 unit text NOT NULL CHECK(unit ~ '^[A-Za-z_]{1,20}$'),
 limit_amount bigint NOT NULL CHECK(limit_amount>=0),
 allocated_amount bigint NOT NULL DEFAULT 0 CHECK(allocated_amount>=0),
 updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX usage_global_metric ON nexo.usage_budgets(metric,unit) WHERE owner_id IS NULL;
CREATE UNIQUE INDEX usage_owner_metric ON nexo.usage_budgets(owner_id,metric,unit) WHERE owner_id IS NOT NULL;
CREATE TABLE nexo.usage_reservations (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), owner_id uuid NOT NULL REFERENCES nexo.users(id),
 operation_key text NOT NULL CHECK(length(operation_key) BETWEEN 1 AND 100), attempt integer NOT NULL CHECK(attempt>0),
 metric text NOT NULL, unit text NOT NULL, quantity bigint NOT NULL CHECK(quantity>0),
 outcome text NOT NULL DEFAULT 'reserved' CHECK(outcome IN ('reserved','confirmed','uncertain')),
 created_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(owner_id,operation_key,attempt,metric,unit)
);
CREATE INDEX usage_owner_created ON nexo.usage_reservations(owner_id,created_at,metric);
ALTER TABLE nexo.usage_budgets ENABLE ROW LEVEL SECURITY;
ALTER TABLE nexo.usage_reservations ENABLE ROW LEVEL SECURITY;
CREATE ROLE nexo_meter NOLOGIN NOBYPASSRLS;
GRANT USAGE ON SCHEMA nexo TO nexo_meter;
GRANT SELECT ON nexo.users TO nexo_meter;
CREATE POLICY meter_users ON nexo.users FOR SELECT TO nexo_meter USING(true);
GRANT SELECT,INSERT,UPDATE ON nexo.usage_budgets,nexo.usage_reservations TO nexo_meter;
CREATE POLICY meter_budgets ON nexo.usage_budgets TO nexo_meter USING(true) WITH CHECK(true);
CREATE POLICY meter_reservations ON nexo.usage_reservations TO nexo_meter USING(true) WITH CHECK(true);
GRANT SELECT ON nexo.usage_budgets,nexo.usage_reservations TO nexo_runtime;
CREATE POLICY runtime_usage_budget ON nexo.usage_budgets FOR SELECT TO nexo_runtime
 USING(owner_id::text=current_setting('nexo.owner_id',true) AND EXISTS(SELECT 1 FROM nexo.users u WHERE u.id=owner_id));
CREATE POLICY runtime_usage_reservations ON nexo.usage_reservations FOR SELECT TO nexo_runtime
 USING(owner_id::text=current_setting('nexo.owner_id',true) AND EXISTS(SELECT 1 FROM nexo.users u WHERE u.id=owner_id));

CREATE FUNCTION nexo.reserve_usage(p_owner uuid,p_key text,p_attempt integer,p_metric text,p_unit text,p_quantity bigint)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE global_budget nexo.usage_budgets; user_budget nexo.usage_budgets; existing bigint;
BEGIN
 IF p_owner::text IS DISTINCT FROM current_setting('nexo.owner_id',true) OR p_quantity<=0
 OR p_attempt<=0 OR NOT EXISTS(SELECT 1 FROM nexo.users WHERE id=p_owner AND status='active') THEN
  RAISE EXCEPTION 'usage_denied' USING ERRCODE='42501';
 END IF;
 -- Lock global, then user, identically for every caller. No reads of private content.
 SELECT * INTO global_budget FROM nexo.usage_budgets WHERE owner_id IS NULL AND metric=p_metric AND unit=p_unit FOR UPDATE;
 SELECT * INTO user_budget FROM nexo.usage_budgets WHERE owner_id=p_owner AND metric=p_metric AND unit=p_unit FOR UPDATE;
 SELECT quantity INTO existing FROM nexo.usage_reservations WHERE owner_id=p_owner AND operation_key=p_key AND attempt=p_attempt AND metric=p_metric AND unit=p_unit;
 IF FOUND THEN RETURN existing=p_quantity; END IF;
 IF global_budget.id IS NULL OR user_budget.id IS NULL THEN RETURN false; END IF;
 IF p_quantity>global_budget.limit_amount-global_budget.allocated_amount OR p_quantity>user_budget.limit_amount-user_budget.allocated_amount THEN RETURN false; END IF;
 UPDATE nexo.usage_budgets SET allocated_amount=allocated_amount+p_quantity,updated_at=now() WHERE id IN(global_budget.id,user_budget.id);
 INSERT INTO nexo.usage_reservations(owner_id,operation_key,attempt,metric,unit,quantity) VALUES(p_owner,p_key,p_attempt,p_metric,p_unit,p_quantity);
 RETURN true;
END $$;
DO $$ DECLARE executor name := current_user; BEGIN
 IF (SELECT proowner FROM pg_proc WHERE oid='nexo.reserve_usage(uuid,text,integer,text,text,bigint)'::regprocedure)<>current_user::regrole THEN
  RAISE EXCEPTION 'migration_executor_must_own_function';
 END IF;
 EXECUTE format('GRANT nexo_meter TO %I',executor);
 GRANT CREATE ON SCHEMA nexo TO nexo_meter;
 REVOKE ALL ON FUNCTION nexo.reserve_usage(uuid,text,integer,text,text,bigint) FROM PUBLIC;
 GRANT EXECUTE ON FUNCTION nexo.reserve_usage(uuid,text,integer,text,text,bigint) TO nexo_runtime;
 ALTER FUNCTION nexo.reserve_usage(uuid,text,integer,text,text,bigint) OWNER TO nexo_meter;
 REVOKE CREATE ON SCHEMA nexo FROM nexo_meter;
 EXECUTE format('REVOKE nexo_meter FROM %I',executor);
END $$;
-- Outcome changes cannot increase/release counters or edit limits.
GRANT UPDATE(outcome) ON nexo.usage_reservations TO nexo_runtime;
CREATE POLICY runtime_usage_outcome ON nexo.usage_reservations FOR UPDATE TO nexo_runtime
 USING(owner_id::text=current_setting('nexo.owner_id',true) AND EXISTS(SELECT 1 FROM nexo.users u WHERE u.id=owner_id))
 WITH CHECK(owner_id::text=current_setting('nexo.owner_id',true) AND EXISTS(SELECT 1 FROM nexo.users u WHERE u.id=owner_id));
REVOKE ALL ON nexo.usage_budgets,nexo.usage_reservations FROM PUBLIC;
COMMENT ON TABLE nexo.usage_budgets IS 'Conservative lifetime allocation caps, no billing, no automatic reset or refund. whatsapp_cost uses currency micros; transcription_calls uses calls.';
