-- Group roles only, no logins/passwords and no changes to existing connections.
CREATE ROLE nexo_runtime NOLOGIN NOBYPASSRLS;
CREATE ROLE nexo_router NOLOGIN NOBYPASSRLS;
GRANT USAGE ON SCHEMA nexo TO nexo_runtime,nexo_router;
GRANT SELECT ON nexo.users,nexo.channel_identities,nexo.channel_connections TO nexo_router;
GRANT SELECT(owner_id,status,available_at) ON nexo.jobs,nexo.outgoing_messages TO nexo_router;
CREATE POLICY router_users ON nexo.users FOR SELECT TO nexo_router USING(true);
CREATE POLICY router_identities ON nexo.channel_identities FOR SELECT TO nexo_router USING(true);
CREATE POLICY router_connections ON nexo.channel_connections FOR SELECT TO nexo_router USING(true);
CREATE POLICY router_jobs ON nexo.jobs FOR SELECT TO nexo_router USING(true);
CREATE POLICY router_outgoing ON nexo.outgoing_messages FOR SELECT TO nexo_router USING(true);

CREATE FUNCTION nexo.resolve_identity(account text,endpoint text,subject text)
RETURNS TABLE(owner_id uuid,identity_id uuid)
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT i.owner_id,i.id FROM nexo.channel_identities i
 JOIN nexo.users u ON u.id=i.owner_id AND u.status='active'
 JOIN nexo.channel_connections c ON c.id=i.connection_id AND c.status='active' AND c.channel='whatsapp'
 WHERE c.external_account_id=account AND c.external_endpoint_id=endpoint
 AND i.external_subject=subject AND i.status='active'
$$;
CREATE FUNCTION nexo.pending_owners()
RETURNS TABLE(owner_id uuid)
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT u.id FROM nexo.users u WHERE u.status='active' AND (
 EXISTS(SELECT 1 FROM nexo.jobs j WHERE j.owner_id=u.id AND j.status IN ('pending','running')) OR
 EXISTS(SELECT 1 FROM nexo.outgoing_messages o WHERE o.owner_id=u.id AND o.status IN ('pending','blocked','sending')))
 ORDER BY u.id
$$;
-- Local-only migration revised before any remote application. The whole transfer
-- is atomic, including temporary rights; failure rolls them back with this DO.
DO $$ DECLARE executor name := current_user; BEGIN
 IF EXISTS(SELECT 1 FROM pg_proc WHERE oid IN ('nexo.resolve_identity(text,text,text)'::regprocedure,
   'nexo.pending_owners()'::regprocedure) AND proowner<>current_user::regrole) THEN
  RAISE EXCEPTION 'migration_executor_must_own_functions';
 END IF;
 EXECUTE format('GRANT nexo_router TO %I',executor);
 GRANT CREATE ON SCHEMA nexo TO nexo_router;
 REVOKE ALL ON FUNCTION nexo.resolve_identity(text,text,text),nexo.pending_owners() FROM PUBLIC;
 GRANT EXECUTE ON FUNCTION nexo.resolve_identity(text,text,text),nexo.pending_owners() TO nexo_runtime;
 ALTER FUNCTION nexo.resolve_identity(text,text,text) OWNER TO nexo_router;
 ALTER FUNCTION nexo.pending_owners() OWNER TO nexo_router;
 REVOKE CREATE ON SCHEMA nexo FROM nexo_router;
 EXECUTE format('REVOKE nexo_router FROM %I',executor);
END $$;

GRANT SELECT ON nexo.users,nexo.channel_connections TO nexo_runtime;
CREATE POLICY runtime_users ON nexo.users FOR SELECT TO nexo_runtime
 USING(id::text=current_setting('nexo.owner_id',true) AND status='active');
CREATE POLICY runtime_connections ON nexo.channel_connections FOR SELECT TO nexo_runtime USING(true);
DO $$ DECLARE t text; BEGIN
 FOREACH t IN ARRAY ARRAY['assistant_settings','channel_identities','conversations','incoming_events','jobs','technical_traces','outgoing_messages','delivery_events','send_reservations'] LOOP
  EXECUTE format('ALTER TABLE nexo.%I FORCE ROW LEVEL SECURITY',t);
  EXECUTE format('CREATE POLICY runtime_owner ON nexo.%I TO nexo_runtime USING(owner_id::text=current_setting(''nexo.owner_id'',true) AND EXISTS(SELECT 1 FROM nexo.users u WHERE u.id=owner_id AND u.status=''active'')) WITH CHECK(owner_id::text=current_setting(''nexo.owner_id'',true) AND EXISTS(SELECT 1 FROM nexo.users u WHERE u.id=owner_id AND u.status=''active''))',t);
  EXECUTE format('GRANT SELECT,INSERT,UPDATE ON nexo.%I TO nexo_runtime',t);
 END LOOP;
END $$;
REVOKE INSERT,UPDATE ON nexo.channel_identities FROM nexo_runtime;
-- Historical runtime grant, removed by acceptance_hardening before starting the
-- corrected backend. Apply the complete migration sequence with writers stopped.
GRANT SELECT,INSERT,UPDATE ON nexo.send_budgets TO nexo_runtime;
CREATE POLICY runtime_transport_budget ON nexo.send_budgets TO nexo_runtime
 USING(EXISTS(SELECT 1 FROM nexo.users WHERE id::text=current_setting('nexo.owner_id',true) AND status='active'))
 WITH CHECK(EXISTS(SELECT 1 FROM nexo.users WHERE id::text=current_setting('nexo.owner_id',true) AND status='active'));
ALTER DEFAULT PRIVILEGES IN SCHEMA nexo REVOKE ALL ON TABLES FROM PUBLIC;
ALTER DEFAULT PRIVILEGES IN SCHEMA nexo REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
