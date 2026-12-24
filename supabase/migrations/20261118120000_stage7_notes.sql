-- Etapa 7: notas Obsidian sincronizadas con un repositorio GitHub privado por usuario.
-- Local hasta que el usuario autorice aplicarla en Supabase remoto. Sin Data API ni programaciones.
CREATE TABLE nexo.notes_connections (
 owner_id uuid PRIMARY KEY REFERENCES nexo.users(id),
 repo_owner text NOT NULL CHECK(repo_owner ~ '^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$'),
 repo_name text NOT NULL CHECK(repo_name ~ '^[A-Za-z0-9._-]{1,100}$' AND repo_name NOT IN ('.','..')),
 branch text NOT NULL CHECK(branch ~ '^[A-Za-z0-9._/-]{1,100}$' AND branch !~ '\.\.'),
 root_path text NOT NULL DEFAULT '' CHECK(root_path ~ '^([^/\\.][^/\\]*(/[^/\\.][^/\\]*)*)?$' AND length(root_path)<=300),
 credentials text NOT NULL,
 generation uuid NOT NULL DEFAULT gen_random_uuid(),
 last_commit_sha text CHECK(last_commit_sha ~ '^[a-f0-9]{40}$'),
 synced_at timestamptz,
 created_at timestamptz NOT NULL DEFAULT now()
);
-- Cambios externos detectados por sondeo incremental (solo rutas y tipo; nunca contenido).
CREATE TABLE nexo.notes_changes (
 owner_id uuid NOT NULL REFERENCES nexo.users(id),
 commit_sha text NOT NULL CHECK(commit_sha ~ '^[a-f0-9]{40}$'),
 path text NOT NULL CHECK(length(path) BETWEEN 1 AND 500),
 change text NOT NULL CHECK(change IN ('added','modified','removed','renamed')),
 detected_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(owner_id,commit_sha,path)
);
-- Escrituras de Nexo: se registran antes de llamar a GitHub; un resultado incierto nunca se reintenta.
-- commit_sha permite excluir los commits propios al detectar cambios externos (sin bucles).
CREATE TABLE nexo.notes_write_attempts (
 owner_id uuid NOT NULL REFERENCES nexo.users(id), operation_key text NOT NULL,
 path text NOT NULL, status text NOT NULL CHECK(status IN ('attempted','written')),
 commit_sha text CHECK(commit_sha ~ '^[a-f0-9]{40}$'), created_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(owner_id,operation_key)
);
CREATE INDEX notes_write_attempts_commit ON nexo.notes_write_attempts(owner_id,commit_sha) WHERE commit_sha IS NOT NULL;
DO $$ DECLARE t text; BEGIN
 FOREACH t IN ARRAY ARRAY['notes_connections','notes_changes','notes_write_attempts'] LOOP
  EXECUTE format('ALTER TABLE nexo.%I ENABLE ROW LEVEL SECURITY',t);
  EXECUTE format('ALTER TABLE nexo.%I FORCE ROW LEVEL SECURITY',t);
  EXECUTE format('CREATE POLICY runtime_owner ON nexo.%I TO nexo_runtime USING(owner_id::text=current_setting(''nexo.owner_id'',true) AND EXISTS(SELECT 1 FROM nexo.users u WHERE u.id=owner_id AND u.status=''active'')) WITH CHECK(owner_id::text=current_setting(''nexo.owner_id'',true) AND EXISTS(SELECT 1 FROM nexo.users u WHERE u.id=owner_id AND u.status=''active''))',t);
  EXECUTE format('REVOKE ALL ON nexo.%I FROM PUBLIC',t);
  EXECUTE format('GRANT SELECT,INSERT,UPDATE,DELETE ON nexo.%I TO nexo_runtime',t);
 END LOOP;
END $$;
COMMENT ON COLUMN nexo.notes_connections.credentials IS 'Token GitHub de grano fino (un solo repositorio, Contents lectura/escritura) cifrado AES-256-GCM con owner como AAD; clave fuera de la base.';
