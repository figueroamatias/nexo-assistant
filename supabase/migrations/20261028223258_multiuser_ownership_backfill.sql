CREATE TABLE nexo.ownership_backfills (
 id uuid PRIMARY KEY, owner_id uuid NOT NULL REFERENCES nexo.users(id), identity_id uuid NOT NULL,
 event_ids uuid[] NOT NULL CHECK(cardinality(event_ids)>0), fingerprints jsonb NOT NULL,
 applied_at timestamptz NOT NULL DEFAULT now(), reverted_at timestamptz,
 FOREIGN KEY(owner_id,identity_id) REFERENCES nexo.channel_identities(owner_id,id)
);
ALTER TABLE nexo.ownership_backfills ENABLE ROW LEVEL SECURITY;
CREATE ROLE nexo_migrator NOLOGIN NOBYPASSRLS;
GRANT USAGE ON SCHEMA nexo TO nexo_migrator;
GRANT SELECT ON nexo.users,nexo.channel_identities,nexo.channel_connections TO nexo_migrator;
CREATE POLICY migrator_users ON nexo.users FOR SELECT TO nexo_migrator USING(true);
CREATE POLICY migrator_identities ON nexo.channel_identities FOR SELECT TO nexo_migrator USING(true);
CREATE POLICY migrator_connections ON nexo.channel_connections FOR SELECT TO nexo_migrator USING(true);
DO $$ DECLARE t text; BEGIN
 FOREACH t IN ARRAY ARRAY['incoming_events','jobs','technical_traces','outgoing_messages','delivery_events','send_reservations'] LOOP
  EXECUTE format('GRANT SELECT,UPDATE ON nexo.%I TO nexo_migrator',t);
  EXECUTE format('CREATE POLICY migrator_ownership ON nexo.%I TO nexo_migrator USING(true) WITH CHECK(true)',t);
 END LOOP;
END $$;
GRANT SELECT,INSERT,UPDATE ON nexo.conversations,nexo.ownership_backfills TO nexo_migrator;
CREATE POLICY migrator_conversations ON nexo.conversations TO nexo_migrator USING(true) WITH CHECK(true);
CREATE POLICY migrator_manifest ON nexo.ownership_backfills TO nexo_migrator USING(true) WITH CHECK(true);
REVOKE ALL ON nexo.ownership_backfills FROM PUBLIC;
COMMENT ON TABLE nexo.ownership_backfills IS 'Reviewed explicit ownership mapping and fingerprints; no content or secret copies. Rollback restores quarantine only if historical fields remain unchanged.';
