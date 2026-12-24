-- Additive operational memory. owner_id is the internal users.id, never an external subject.
CREATE TABLE nexo.assistant_memories (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 owner_id uuid NOT NULL REFERENCES nexo.users(id), identity_id uuid NOT NULL, conversation_id uuid NOT NULL,
 category text NOT NULL CHECK(category IN ('preference','fact','context')),
 topic text NOT NULL CHECK(length(topic) BETWEEN 1 AND 80),
 key_hash text NOT NULL CHECK(key_hash ~ '^[a-f0-9]{64}$'),
 value text NOT NULL CHECK(length(value) BETWEEN 1 AND 600),
 source text NOT NULL CHECK(source IN ('explicit_user','strong_user_preference')),
 source_message_id text NOT NULL CHECK(length(source_message_id) BETWEEN 1 AND 200), source_at timestamptz NOT NULL,
 confidence numeric NOT NULL CHECK(confidence BETWEEN 0 AND 1),
 status text NOT NULL DEFAULT 'active' CHECK(status='active'),
 created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(), expires_at timestamptz,
 UNIQUE(owner_id,key_hash),
 FOREIGN KEY(owner_id,identity_id,conversation_id) REFERENCES nexo.conversations(owner_id,identity_id,id),
 CHECK(category<>'context' OR expires_at IS NOT NULL)
);
CREATE INDEX memory_owner_recent ON nexo.assistant_memories(owner_id,updated_at DESC,id DESC);
CREATE INDEX memory_expiry ON nexo.assistant_memories(owner_id,expires_at) WHERE expires_at IS NOT NULL;
CREATE TABLE nexo.memory_tombstones (
 owner_id uuid NOT NULL REFERENCES nexo.users(id), key_hash text NOT NULL CHECK(key_hash='*' OR key_hash ~ '^[a-f0-9]{64}$'),
 suppressed_at timestamptz NOT NULL, PRIMARY KEY(owner_id,key_hash)
);
COMMENT ON TABLE nexo.memory_tombstones IS 'Minimal hashed topic suppression metadata, no deleted content; only newer explicit user input can restore memory.';
DO $$ DECLARE t text; BEGIN
 FOREACH t IN ARRAY ARRAY['assistant_memories','memory_tombstones'] LOOP
  EXECUTE format('ALTER TABLE nexo.%I ENABLE ROW LEVEL SECURITY',t);
  EXECUTE format('ALTER TABLE nexo.%I FORCE ROW LEVEL SECURITY',t);
  EXECUTE format('REVOKE ALL ON nexo.%I FROM PUBLIC',t);
  EXECUTE format('CREATE POLICY runtime_owner ON nexo.%I TO nexo_runtime USING(owner_id::text=current_setting(''nexo.owner_id'',true) AND EXISTS(SELECT 1 FROM nexo.users u WHERE u.id=owner_id AND u.status=''active'')) WITH CHECK(owner_id::text=current_setting(''nexo.owner_id'',true) AND EXISTS(SELECT 1 FROM nexo.users u WHERE u.id=owner_id AND u.status=''active''))',t);
 END LOOP;
END $$;
GRANT SELECT,INSERT,UPDATE,DELETE ON nexo.assistant_memories TO nexo_runtime;
-- Runtime may suppress memories but cannot remove suppression metadata.
GRANT SELECT,INSERT,UPDATE ON nexo.memory_tombstones TO nexo_runtime;
-- Local rollback, only after stopping writers: DROP TABLE nexo.assistant_memories; DROP TABLE nexo.memory_tombstones;
