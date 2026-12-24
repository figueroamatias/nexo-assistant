-- Additive: NULL owner_id means historical quarantine, never a default user.
CREATE TABLE nexo.users (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 display_name text NOT NULL CHECK(length(display_name) BETWEEN 1 AND 120),
 status text NOT NULL DEFAULT 'active' CHECK(status IN ('active','disabled','deletion_pending')),
 created_at timestamptz NOT NULL DEFAULT now(), disabled_at timestamptz
);
CREATE TABLE nexo.assistant_settings (
 owner_id uuid PRIMARY KEY REFERENCES nexo.users(id),
 timezone text NOT NULL DEFAULT 'America/Argentina/Buenos_Aires',
 locale text NOT NULL DEFAULT 'es-AR',
 preferences jsonb NOT NULL DEFAULT '{}' CHECK(jsonb_typeof(preferences)='object'),
 version integer NOT NULL DEFAULT 1 CHECK(version>0), updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE nexo.channel_connections (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 channel text NOT NULL CHECK(channel IN ('whatsapp','local')),
 external_account_id text NOT NULL, external_endpoint_id text NOT NULL,
 status text NOT NULL DEFAULT 'disabled' CHECK(status IN ('active','disabled','suspended')),
 UNIQUE(channel,external_account_id,external_endpoint_id)
);
CREATE TABLE nexo.channel_identities (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), owner_id uuid NOT NULL REFERENCES nexo.users(id),
 connection_id uuid NOT NULL REFERENCES nexo.channel_connections(id), external_subject text NOT NULL,
 status text NOT NULL DEFAULT 'active' CHECK(status IN ('active','revoked')),
 verified_at timestamptz NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(owner_id,id), UNIQUE(owner_id,connection_id,id)
);
CREATE UNIQUE INDEX channel_active_subject ON nexo.channel_identities(connection_id,external_subject) WHERE status='active';
CREATE INDEX channel_identity_owner ON nexo.channel_identities(owner_id,status);
CREATE TABLE nexo.conversations (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), owner_id uuid NOT NULL REFERENCES nexo.users(id),
 identity_id uuid NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
 FOREIGN KEY(owner_id,identity_id) REFERENCES nexo.channel_identities(owner_id,id),
 UNIQUE(owner_id,id), UNIQUE(owner_id,identity_id), UNIQUE(owner_id,identity_id,id)
);

ALTER TABLE nexo.incoming_events ADD COLUMN owner_id uuid REFERENCES nexo.users(id),
 ADD COLUMN identity_id uuid, ADD COLUMN conversation_id uuid,
 ADD CONSTRAINT incoming_owner_id UNIQUE(owner_id,id),
 ADD CONSTRAINT incoming_identity_fk FOREIGN KEY(owner_id,identity_id) REFERENCES nexo.channel_identities(owner_id,id),
 ADD CONSTRAINT incoming_conversation_fk FOREIGN KEY(owner_id,identity_id,conversation_id) REFERENCES nexo.conversations(owner_id,identity_id,id),
 ADD CONSTRAINT incoming_scope_complete CHECK((owner_id IS NULL AND identity_id IS NULL AND conversation_id IS NULL)
 OR (owner_id IS NOT NULL AND identity_id IS NOT NULL AND conversation_id IS NOT NULL));
ALTER TABLE nexo.jobs ADD COLUMN owner_id uuid REFERENCES nexo.users(id),
 ADD CONSTRAINT jobs_owner_id UNIQUE(owner_id,id),
 ADD CONSTRAINT jobs_event_owner FOREIGN KEY(owner_id,event_id) REFERENCES nexo.incoming_events(owner_id,id);
ALTER TABLE nexo.technical_traces ADD COLUMN owner_id uuid REFERENCES nexo.users(id),
 ADD CONSTRAINT traces_job_owner FOREIGN KEY(owner_id,job_id) REFERENCES nexo.jobs(owner_id,id);
ALTER TABLE nexo.outgoing_messages ADD COLUMN owner_id uuid REFERENCES nexo.users(id),
 ADD COLUMN conversation_id uuid, ADD COLUMN identity_id uuid,
 ADD COLUMN send_token uuid,
 ADD CONSTRAINT outgoing_owner_id UNIQUE(owner_id,id),
 ADD CONSTRAINT outgoing_event_owner FOREIGN KEY(owner_id,event_id) REFERENCES nexo.incoming_events(owner_id,id),
 ADD CONSTRAINT outgoing_conversation_owner FOREIGN KEY(owner_id,identity_id,conversation_id) REFERENCES nexo.conversations(owner_id,identity_id,id),
 ADD CONSTRAINT outgoing_scope_complete CHECK((owner_id IS NULL AND conversation_id IS NULL AND identity_id IS NULL)
 OR (owner_id IS NOT NULL AND conversation_id IS NOT NULL AND identity_id IS NOT NULL));
ALTER TABLE nexo.delivery_events ADD COLUMN owner_id uuid REFERENCES nexo.users(id),
 ADD CONSTRAINT delivery_outgoing_owner FOREIGN KEY(owner_id,outgoing_id) REFERENCES nexo.outgoing_messages(owner_id,id);
ALTER TABLE nexo.send_reservations ADD COLUMN owner_id uuid REFERENCES nexo.users(id),
 ADD CONSTRAINT reservations_outgoing_owner FOREIGN KEY(owner_id,outgoing_id) REFERENCES nexo.outgoing_messages(owner_id,id);
CREATE INDEX incoming_owner_conversation ON nexo.incoming_events(owner_id,conversation_id,received_at,id);
CREATE INDEX jobs_owner_available ON nexo.jobs(owner_id,status,available_at,id);
CREATE INDEX outgoing_owner_available ON nexo.outgoing_messages(owner_id,status,available_at,id);
CREATE INDEX traces_owner_job ON nexo.technical_traces(owner_id,job_id);
CREATE INDEX delivery_owner_outgoing ON nexo.delivery_events(owner_id,outgoing_id);
CREATE INDEX reservations_owner ON nexo.send_reservations(owner_id,outgoing_id);

ALTER TABLE nexo.users ENABLE ROW LEVEL SECURITY;
ALTER TABLE nexo.assistant_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE nexo.channel_connections ENABLE ROW LEVEL SECURITY;
ALTER TABLE nexo.channel_identities ENABLE ROW LEVEL SECURITY;
ALTER TABLE nexo.conversations ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON ALL TABLES IN SCHEMA nexo FROM PUBLIC;
COMMENT ON COLUMN nexo.incoming_events.owner_id IS 'NULL = quarantined history; assign only using reviewed evidence.';
COMMENT ON TABLE nexo.send_budgets IS 'Preserved shared lifetime transport cap, additional to user/global usage limits.';
