-- Etapa 8 · programación en Supabase, independiente de Render. Se aplica DESPUÉS de la migración
-- 20261119120000_stage8_automations.sql y solo con autorización explícita del usuario.
-- Requiere pg_cron y pg_net (disponibles en el plan gratuito de Supabase) y un secreto en Supabase Vault:
--   SELECT vault.create_secret('<mismo valor que AUTOMATION_WAKE_SECRET en Render>','nexo_automation_wake');
-- Reversión: SELECT cron.unschedule('nexo-automation-tick'); DROP FUNCTION nexo.automation_cron_tick();
CREATE EXTENSION IF NOT EXISTS pg_cron;
CREATE EXTENSION IF NOT EXISTS pg_net;
-- El job corre como el rol que lo programa. Encola cada usuario con nexo_runtime (RLS del dueño).
DO $$ BEGIN EXECUTE format('GRANT nexo_runtime TO %I',current_user); END $$;

-- Cada 5 minutos: encola en SQL los avisos de recordatorio vencidos (aunque Render esté caído o dormido) y,
-- solo si hay trabajo, despierta a Render para que envíe los avisos y corra las revisiones horarias.
-- No lee contenido privado ni credenciales de usuarios; el secreto de Vault solo autentica el despertador.
CREATE OR REPLACE FUNCTION nexo.automation_cron_tick() RETURNS integer
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE queued integer; secret text;
BEGIN
 queued:=nexo.automation_cron_queue();
 IF nexo.wake_needed() THEN
  SELECT decrypted_secret INTO secret FROM vault.decrypted_secrets WHERE name='nexo_automation_wake';
  IF secret IS NOT NULL THEN
   PERFORM net.http_post(url:='https://your-service.onrender.com/internal/automations/wake',
    headers:=jsonb_build_object('x-nexo-wake',secret,'content-type','application/json'),body:='{}'::jsonb,timeout_milliseconds:=60000);
   -- 60 s: a cold start of Render free takes ~27 s (2026-11-20); with 10 s every wake of a sleeping Render showed as a timeout.
  END IF;
 END IF;
 RETURN queued;
END $$;
REVOKE ALL ON FUNCTION nexo.automation_cron_tick() FROM PUBLIC;
SELECT cron.schedule('nexo-automation-tick','*/5 * * * *','SELECT nexo.automation_cron_tick()');
