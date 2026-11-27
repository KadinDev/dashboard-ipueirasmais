-- Nao compartilhe o resultado: copiar SOMENTE para o secret WEATHER_CRON_SECRET
-- da Edge Function. A chave da WeatherAPI nao e usada neste SQL.
CREATE EXTENSION IF NOT EXISTS supabase_vault WITH SCHEMA vault;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM vault.secrets WHERE name = 'weather_cron_secret') THEN
    PERFORM vault.create_secret(
      replace(gen_random_uuid()::text, '-', '') || replace(gen_random_uuid()::text, '-', ''),
      'weather_cron_secret', 'Autorizacao exclusiva do agendamento do clima'
    );
  END IF;
END $$;
SELECT decrypted_secret AS copiar_para_weather_cron_secret
FROM vault.decrypted_secrets WHERE name = 'weather_cron_secret';
