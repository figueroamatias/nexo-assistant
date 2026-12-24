-- Additive local-only conversation state. Uses the existing owner scope and meter.
ALTER TABLE nexo.usage_budgets DROP CONSTRAINT usage_budgets_metric_check;
ALTER TABLE nexo.usage_budgets ADD CONSTRAINT usage_budgets_metric_check
 CHECK(metric IN ('whatsapp_cost','transcription_calls','llm_tokens'));
-- No budgets are enabled here. Missing personal OR global budget denies inference.
CREATE TABLE nexo.assistant_turns (
 owner_id uuid NOT NULL REFERENCES nexo.users(id), conversation_id uuid NOT NULL,
 message_id text NOT NULL CHECK(length(message_id) BETWEEN 1 AND 150),
 sequence bigint GENERATED ALWAYS AS IDENTITY,
 kind text NOT NULL CHECK(kind IN ('text','audio')),
 input_text text, reply_text text,
 status text NOT NULL CHECK(status IN ('processing','complete')),
 claim_id uuid NOT NULL DEFAULT gen_random_uuid(),
 created_at timestamptz NOT NULL DEFAULT now(), expires_at timestamptz NOT NULL,
 PRIMARY KEY(owner_id,message_id),
 FOREIGN KEY(owner_id,conversation_id) REFERENCES nexo.conversations(owner_id,id)
);
CREATE INDEX assistant_turn_context ON nexo.assistant_turns(owner_id,conversation_id,sequence DESC);
CREATE TABLE nexo.assistant_operations (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), owner_id uuid NOT NULL REFERENCES nexo.users(id),
 conversation_id uuid NOT NULL, draft jsonb NOT NULL CHECK(jsonb_typeof(draft)='object'),
 version integer NOT NULL DEFAULT 1 CHECK(version>0),
 status text NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','cancelled','expired','executing','succeeded','uncertain')),
 idempotency_key uuid NOT NULL DEFAULT gen_random_uuid() UNIQUE,
 created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
 expires_at timestamptz NOT NULL,
 FOREIGN KEY(owner_id,conversation_id) REFERENCES nexo.conversations(owner_id,id)
);
CREATE UNIQUE INDEX assistant_one_pending ON nexo.assistant_operations(owner_id,conversation_id) WHERE status='pending';
CREATE INDEX assistant_operation_owner ON nexo.assistant_operations(owner_id,conversation_id,updated_at DESC);
DO $$ DECLARE t text; BEGIN
 FOREACH t IN ARRAY ARRAY['assistant_turns','assistant_operations'] LOOP
  EXECUTE format('ALTER TABLE nexo.%I ENABLE ROW LEVEL SECURITY',t);
  EXECUTE format('ALTER TABLE nexo.%I FORCE ROW LEVEL SECURITY',t);
  EXECUTE format('CREATE POLICY runtime_owner ON nexo.%I TO nexo_runtime USING(owner_id::text=current_setting(''nexo.owner_id'',true) AND EXISTS(SELECT 1 FROM nexo.users u WHERE u.id=owner_id AND u.status=''active'')) WITH CHECK(owner_id::text=current_setting(''nexo.owner_id'',true) AND EXISTS(SELECT 1 FROM nexo.users u WHERE u.id=owner_id AND u.status=''active''))',t);
  EXECUTE format('GRANT SELECT,INSERT,UPDATE ON nexo.%I TO nexo_runtime',t);
  EXECUTE format('REVOKE ALL ON nexo.%I FROM PUBLIC',t);
 END LOOP;
END $$;
GRANT USAGE,SELECT ON SEQUENCE nexo.assistant_turns_sequence_seq TO nexo_runtime;
COMMENT ON TABLE nexo.assistant_turns IS 'Ephemeral context text expires; owner/message dedup ledger remains with text nulled on expiry/purge. No retrieved memories are stored.';
COMMENT ON TABLE nexo.assistant_operations IS 'Versioned drafts. Executing/uncertain are never automatically retried; operator reconciliation required. No live providers in stage 3.';
