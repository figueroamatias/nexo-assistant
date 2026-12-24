CREATE SCHEMA nexo;
REVOKE ALL ON SCHEMA nexo FROM PUBLIC;
CREATE TABLE nexo.incoming_events (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 provider_id text NOT NULL UNIQUE,
 payload jsonb NOT NULL,
 received_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE nexo.jobs (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 event_id uuid NOT NULL UNIQUE REFERENCES nexo.incoming_events(id),
 status text NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','running','done','failed')),
 attempts integer NOT NULL DEFAULT 0 CHECK(attempts>=0),
 available_at timestamptz NOT NULL DEFAULT now(),
 lease_until timestamptz,
 lease_token uuid,
 created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX jobs_available ON nexo.jobs(status,available_at);
CREATE TABLE nexo.technical_traces (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 job_id uuid NOT NULL REFERENCES nexo.jobs(id),
 code text NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX traces_job ON nexo.technical_traces(job_id);
ALTER TABLE nexo.incoming_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE nexo.jobs ENABLE ROW LEVEL SECURITY;
ALTER TABLE nexo.technical_traces ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON ALL TABLES IN SCHEMA nexo FROM PUBLIC;
COMMENT ON SCHEMA nexo IS 'Internal backend only. Never expose through Data API.';
