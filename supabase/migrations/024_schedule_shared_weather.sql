-- Aplicar APENAS apos publicar refresh-weather e configurar o segredo no Vault.
BEGIN;
CREATE EXTENSION IF NOT EXISTS pg_cron;
CREATE EXTENSION IF NOT EXISTS pg_net WITH SCHEMA extensions;
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM vault.decrypted_secrets
    WHERE name = 'weather_cron_secret' AND char_length(decrypted_secret) BETWEEN 32 AND 256
  ) THEN RAISE EXCEPTION 'Configure weather_cron_secret no Vault primeiro'; END IF;
END $$;
SELECT cron.schedule('ipueiras-weather-refresh', '7 */2 * * *', $job$
  SELECT net.http_post(
    url := 'https://jtszchxdlbcrpqabpims.supabase.co/functions/v1/refresh-weather',
    headers := jsonb_build_object('Content-Type', 'application/json',
      'x-weather-cron-secret', (SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'weather_cron_secret' LIMIT 1)),
    body := '{}'::jsonb, timeout_milliseconds := 45000
  );
$job$);
COMMIT;
