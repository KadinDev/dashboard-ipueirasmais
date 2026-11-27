-- Depois de publicar a funcao e configurar os dois secrets; nao retorna segredos.
SELECT net.http_post(
  url := 'https://jtszchxdlbcrpqabpims.supabase.co/functions/v1/refresh-weather',
  headers := jsonb_build_object('Content-Type', 'application/json',
    'x-weather-cron-secret', (SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'weather_cron_secret' LIMIT 1)),
  body := '{}'::jsonb, timeout_milliseconds := 45000
) AS request_id;
