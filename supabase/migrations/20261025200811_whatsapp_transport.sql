-- Additive transport state; existing stage 1 events remain historical and unscoped.
ALTER TABLE nexo.incoming_events ADD COLUMN account_id text,
  ADD COLUMN phone_number_id text, ADD COLUMN processed_text text,
  ADD COLUMN processed_at timestamptz;
ALTER TABLE nexo.jobs ADD COLUMN error_code text;
CREATE INDEX incoming_contact_window ON nexo.incoming_events(account_id,phone_number_id,(payload->>'from'));

CREATE TABLE nexo.outgoing_messages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  event_id uuid NOT NULL UNIQUE REFERENCES nexo.incoming_events(id),
  account_id text NOT NULL, phone_number_id text NOT NULL, recipient text NOT NULL,
  kind text NOT NULL DEFAULT 'service' CHECK(kind IN ('service','template')),
  body text NOT NULL CHECK(length(body) BETWEEN 1 AND 4096),
  status text NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','sending','accepted','unknown','failed','blocked')),
  attempts integer NOT NULL DEFAULT 0 CHECK(attempts>=0),
  available_at timestamptz NOT NULL DEFAULT now(), lease_until timestamptz,
  provider_id text UNIQUE, error_code text,
  created_at timestamptz NOT NULL DEFAULT now(), accepted_at timestamptz
);
CREATE INDEX outgoing_available ON nexo.outgoing_messages(status,available_at);
CREATE TABLE nexo.send_budgets (
  phone_number_id text NOT NULL, currency text NOT NULL,
  limit_micros bigint NOT NULL CHECK(limit_micros>=0),
  reserved_micros bigint NOT NULL DEFAULT 0 CHECK(reserved_micros>=0),
  PRIMARY KEY(phone_number_id,currency)
);
CREATE TABLE nexo.send_reservations (
  outgoing_id uuid NOT NULL REFERENCES nexo.outgoing_messages(id),
  attempt integer NOT NULL, phone_number_id text NOT NULL, currency text NOT NULL,
  amount_micros bigint NOT NULL CHECK(amount_micros>0),
  pricing_source text NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(outgoing_id,attempt)
);
CREATE TABLE nexo.delivery_events (
  provider_id text NOT NULL, status text NOT NULL CHECK(status IN ('sent','delivered','read','failed')),
  provider_timestamp timestamptz NOT NULL,
  outgoing_id uuid NOT NULL REFERENCES nexo.outgoing_messages(id),
  pricing jsonb, error_codes jsonb,
  received_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(provider_id,status,provider_timestamp)
);
CREATE INDEX delivery_outgoing ON nexo.delivery_events(outgoing_id,provider_timestamp);
ALTER TABLE nexo.outgoing_messages ENABLE ROW LEVEL SECURITY;
ALTER TABLE nexo.send_budgets ENABLE ROW LEVEL SECURITY;
ALTER TABLE nexo.send_reservations ENABLE ROW LEVEL SECURITY;
ALTER TABLE nexo.delivery_events ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON nexo.outgoing_messages,nexo.send_budgets,nexo.send_reservations,nexo.delivery_events FROM PUBLIC;
COMMENT ON TABLE nexo.send_budgets IS 'Conservative lifetime budget. Reservations are not automatically refunded or reset.';
