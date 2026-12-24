-- Etapa 6: cursor de la revision de importantes (solo agrega columnas).
ALTER TABLE nexo.gmail_connections ADD COLUMN review_history_id text, ADD COLUMN reviewed_at timestamptz;
COMMENT ON COLUMN nexo.gmail_connections.review_history_id IS 'Gmail historyId desde el cual continua la revision; NULL fuerza la busqueda de respaldo.';

-- Preferencias por remitente: solo el hash de la direccion normalizada, nunca la direccion.
CREATE TABLE nexo.gmail_sender_preferences (
 owner_id uuid NOT NULL REFERENCES nexo.users(id), account text NOT NULL CHECK(account IN ('personal','university')),
 sender_hash text NOT NULL CHECK(sender_hash ~ '^[a-f0-9]{64}$'), preference text NOT NULL CHECK(preference IN ('always','never')),
 updated_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(owner_id,account,sender_hash)
);
ALTER TABLE nexo.gmail_sender_preferences ENABLE ROW LEVEL SECURITY;
ALTER TABLE nexo.gmail_sender_preferences FORCE ROW LEVEL SECURITY;
CREATE POLICY runtime_owner ON nexo.gmail_sender_preferences TO nexo_runtime USING(owner_id::text=current_setting('nexo.owner_id',true) AND EXISTS(SELECT 1 FROM nexo.users u WHERE u.id=owner_id AND u.status='active')) WITH CHECK(owner_id::text=current_setting('nexo.owner_id',true) AND EXISTS(SELECT 1 FROM nexo.users u WHERE u.id=owner_id AND u.status='active'));
REVOKE ALL ON nexo.gmail_sender_preferences FROM PUBLIC;
GRANT SELECT,INSERT,UPDATE,DELETE ON nexo.gmail_sender_preferences TO nexo_runtime;
