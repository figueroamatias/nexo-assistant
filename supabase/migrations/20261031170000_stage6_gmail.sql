-- Local stage 6 only. No scheduler, remote migration or public Data API grants.
CREATE TABLE nexo.gmail_connections (
 owner_id uuid NOT NULL REFERENCES nexo.users(id), account text NOT NULL CHECK(account IN ('personal','university')),
 email text NOT NULL, credentials text NOT NULL, expires_at timestamptz NOT NULL,
 generation uuid NOT NULL DEFAULT gen_random_uuid(), PRIMARY KEY(owner_id,account)
);
CREATE TABLE nexo.gmail_oauth_requests (
 owner_id uuid NOT NULL REFERENCES nexo.users(id), account text NOT NULL CHECK(account IN ('personal','university')),
 ticket_hash text UNIQUE, state_hash text UNIQUE, browser_hash text, verifier text, expires_at timestamptz NOT NULL,
 PRIMARY KEY(owner_id,account)
);
CREATE TABLE nexo.gmail_alerts (
 owner_id uuid NOT NULL REFERENCES nexo.users(id), account text NOT NULL CHECK(account IN ('personal','university')),
 message_id text NOT NULL, sender text NOT NULL, subject text NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(owner_id,account,message_id)
);
CREATE TABLE nexo.gmail_send_attempts (
 owner_id uuid NOT NULL REFERENCES nexo.users(id), operation_key text NOT NULL, status text NOT NULL CHECK(status IN ('attempted','sent')),
 gmail_message_id text, created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(owner_id,operation_key)
);
DO $$ DECLARE t text; BEGIN
 FOREACH t IN ARRAY ARRAY['gmail_connections','gmail_oauth_requests','gmail_alerts','gmail_send_attempts'] LOOP
  EXECUTE format('ALTER TABLE nexo.%I ENABLE ROW LEVEL SECURITY',t);
  EXECUTE format('ALTER TABLE nexo.%I FORCE ROW LEVEL SECURITY',t);
  EXECUTE format('CREATE POLICY runtime_owner ON nexo.%I TO nexo_runtime USING(owner_id::text=current_setting(''nexo.owner_id'',true) AND EXISTS(SELECT 1 FROM nexo.users u WHERE u.id=owner_id AND u.status=''active'')) WITH CHECK(owner_id::text=current_setting(''nexo.owner_id'',true) AND EXISTS(SELECT 1 FROM nexo.users u WHERE u.id=owner_id AND u.status=''active''))',t);
  EXECUTE format('REVOKE ALL ON nexo.%I FROM PUBLIC',t);
  EXECUTE format('GRANT SELECT,INSERT,UPDATE,DELETE ON nexo.%I TO nexo_runtime',t);
 END LOOP;
END $$;
GRANT SELECT(owner_id,ticket_hash,state_hash,expires_at) ON nexo.gmail_oauth_requests TO nexo_router;
CREATE POLICY router_gmail_oauth ON nexo.gmail_oauth_requests FOR SELECT TO nexo_router USING(true);
CREATE FUNCTION nexo.gmail_oauth_owner(capability text,is_state boolean) RETURNS uuid
LANGUAGE sql SECURITY DEFINER STABLE SET search_path=pg_catalog AS $$
 SELECT r.owner_id FROM nexo.gmail_oauth_requests r JOIN nexo.users u ON u.id=r.owner_id
 WHERE length(capability)=64 AND capability ~ '^[a-f0-9]+$' AND u.status='active' AND r.expires_at>now()
 AND CASE WHEN is_state THEN r.state_hash=capability ELSE r.ticket_hash=capability END
$$;
REVOKE ALL ON FUNCTION nexo.gmail_oauth_owner(text,boolean) FROM PUBLIC;
DO $$ DECLARE executor name := current_user; BEGIN
 EXECUTE format('GRANT nexo_router TO %I',executor);
 GRANT CREATE ON SCHEMA nexo TO nexo_router;
 GRANT EXECUTE ON FUNCTION nexo.gmail_oauth_owner(text,boolean) TO nexo_runtime;
 ALTER FUNCTION nexo.gmail_oauth_owner(text,boolean) OWNER TO nexo_router;
 REVOKE CREATE ON SCHEMA nexo FROM nexo_router;
 EXECUTE format('REVOKE nexo_router FROM %I',executor);
END $$;
COMMENT ON COLUMN nexo.gmail_connections.credentials IS 'AES-256-GCM with owner and account as AAD; key stored outside database.';
