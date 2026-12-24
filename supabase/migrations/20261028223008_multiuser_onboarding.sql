CREATE TABLE nexo.invitations (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), token_hash text NOT NULL UNIQUE CHECK(token_hash ~ '^[a-f0-9]{64}$'),
 display_name text NOT NULL CHECK(length(display_name) BETWEEN 1 AND 120),
 connection_id uuid NOT NULL REFERENCES nexo.channel_connections(id), expected_subject text NOT NULL CHECK(length(expected_subject) BETWEEN 1 AND 100),
 status text NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','accepted','revoked')),
 expires_at timestamptz NOT NULL, accepted_user_id uuid REFERENCES nexo.users(id),
 created_at timestamptz NOT NULL DEFAULT now(), accepted_at timestamptz,
 CHECK((status='accepted' AND accepted_user_id IS NOT NULL AND accepted_at IS NOT NULL) OR (status<>'accepted' AND accepted_user_id IS NULL AND accepted_at IS NULL))
);
CREATE INDEX invitations_pending ON nexo.invitations(status,expires_at);
CREATE TABLE nexo.audit_events (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), actor text NOT NULL, action text NOT NULL,
 subject_user_id uuid REFERENCES nexo.users(id), invitation_id uuid REFERENCES nexo.invitations(id),
 verification_reference text, created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX audit_user_created ON nexo.audit_events(subject_user_id,created_at);
ALTER TABLE nexo.invitations ENABLE ROW LEVEL SECURITY;
ALTER TABLE nexo.audit_events ENABLE ROW LEVEL SECURITY;
CREATE ROLE nexo_operator NOLOGIN NOBYPASSRLS;
GRANT USAGE ON SCHEMA nexo TO nexo_operator;
DO $$ DECLARE t text; BEGIN
 FOREACH t IN ARRAY ARRAY['users','assistant_settings','channel_connections','channel_identities','usage_budgets','invitations'] LOOP
  EXECUTE format('GRANT SELECT,INSERT,UPDATE ON nexo.%I TO nexo_operator',t);
  EXECUTE format('CREATE POLICY operator_manage ON nexo.%I TO nexo_operator USING(true) WITH CHECK(true)',t);
 END LOOP;
END $$;
-- Minimal technical state for deactivation; no payload/body or private conversation access.
GRANT SELECT(id,owner_id,status),UPDATE(status,error_code,lease_until) ON nexo.outgoing_messages TO nexo_operator;
CREATE POLICY operator_outgoing_state ON nexo.outgoing_messages TO nexo_operator USING(true) WITH CHECK(true);
GRANT INSERT,SELECT ON nexo.audit_events TO nexo_operator;
CREATE POLICY operator_audit ON nexo.audit_events TO nexo_operator USING(true) WITH CHECK(true);
REVOKE ALL ON nexo.invitations,nexo.audit_events FROM PUBLIC;
