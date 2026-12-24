-- Local stage 5 only. No public Data API grants, scheduler or remote execution.
CREATE TABLE nexo.calendar_connections (
 owner_id uuid PRIMARY KEY REFERENCES nexo.users(id),
 credentials text NOT NULL, expires_at timestamptz NOT NULL,
 generation uuid NOT NULL DEFAULT gen_random_uuid(), sync_token text
);
CREATE TABLE nexo.calendar_oauth_requests (
 owner_id uuid PRIMARY KEY REFERENCES nexo.users(id),
 ticket_hash text UNIQUE, state_hash text UNIQUE, browser_hash text, verifier text,
 expires_at timestamptz NOT NULL
);
CREATE TABLE nexo.calendar_events (
 owner_id uuid NOT NULL REFERENCES nexo.users(id), event_id text NOT NULL,
 event jsonb NOT NULL, priority text CHECK(priority IN ('alta','media','baja')),
 agent_reminders jsonb NOT NULL DEFAULT '[]'::jsonb,
 PRIMARY KEY(owner_id,event_id)
);
DO $$ DECLARE t text; BEGIN
 FOREACH t IN ARRAY ARRAY['calendar_connections','calendar_oauth_requests','calendar_events'] LOOP
  EXECUTE format('ALTER TABLE nexo.%I ENABLE ROW LEVEL SECURITY',t);
  EXECUTE format('ALTER TABLE nexo.%I FORCE ROW LEVEL SECURITY',t);
  EXECUTE format('CREATE POLICY runtime_owner ON nexo.%I TO nexo_runtime USING(owner_id::text=current_setting(''nexo.owner_id'',true) AND EXISTS(SELECT 1 FROM nexo.users u WHERE u.id=owner_id AND u.status=''active'')) WITH CHECK(owner_id::text=current_setting(''nexo.owner_id'',true) AND EXISTS(SELECT 1 FROM nexo.users u WHERE u.id=owner_id AND u.status=''active''))',t);
  EXECUTE format('REVOKE ALL ON nexo.%I FROM PUBLIC',t);
  EXECUTE format('GRANT SELECT,INSERT,UPDATE,DELETE ON nexo.%I TO nexo_runtime',t);
 END LOOP;
END $$;
-- OAuth callback has no logged-in channel context. This tightly scoped resolver accepts
-- only a 256-bit one-use capability hash and returns no credentials or calendar data.
-- Definer is the existing non-bypass router. It cannot read token ciphertext.
GRANT SELECT(owner_id,ticket_hash,state_hash,expires_at) ON nexo.calendar_oauth_requests TO nexo_router;
CREATE POLICY router_calendar_oauth ON nexo.calendar_oauth_requests FOR SELECT TO nexo_router USING(true);
CREATE FUNCTION nexo.calendar_oauth_owner(capability text,is_state boolean) RETURNS uuid
LANGUAGE sql SECURITY DEFINER STABLE SET search_path=pg_catalog AS $$
 SELECT r.owner_id FROM nexo.calendar_oauth_requests r JOIN nexo.users u ON u.id=r.owner_id
 WHERE length(capability)=64 AND capability ~ '^[a-f0-9]+$' AND u.status='active' AND r.expires_at>now()
 AND CASE WHEN is_state THEN r.state_hash=capability ELSE r.ticket_hash=capability END
$$;
REVOKE ALL ON FUNCTION nexo.calendar_oauth_owner(text,boolean) FROM PUBLIC;
DO $$ DECLARE executor name := current_user; BEGIN
 EXECUTE format('GRANT nexo_router TO %I',executor);
 GRANT CREATE ON SCHEMA nexo TO nexo_router;
 GRANT EXECUTE ON FUNCTION nexo.calendar_oauth_owner(text,boolean) TO nexo_runtime;
 ALTER FUNCTION nexo.calendar_oauth_owner(text,boolean) OWNER TO nexo_router;
 REVOKE CREATE ON SCHEMA nexo FROM nexo_router;
 EXECUTE format('REVOKE nexo_router FROM %I',executor);
END $$;
COMMENT ON COLUMN nexo.calendar_connections.credentials IS 'AES-256-GCM, owner ID as AAD. Encryption key stored outside database.';
COMMENT ON COLUMN nexo.calendar_events.agent_reminders IS 'Minutes before start; inert preferences only, no WhatsApp delivery until stage 8 authorization.';
