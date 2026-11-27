-- Somente leitura. O cache deve conter uma linha; controle deve ter last_success_at.
SELECT city_slug, temperature_c, description, observed_at, refreshed_at,
  now() - refreshed_at AS idade_da_consulta FROM public.weather_cache;
SELECT city_slug, last_attempt_at, last_success_at, next_attempt_at,
  lease_until FROM public.weather_refresh_control;
SELECT jobname, schedule, active FROM cron.job WHERE jobname = 'ipueiras-weather-refresh';
SELECT 'anon' AS role_name,
  has_table_privilege('anon', 'public.weather_cache', 'SELECT') AS pode_ler_clima,
  has_table_privilege('anon', 'public.weather_cache', 'UPDATE') AS pode_alterar_clima,
  has_table_privilege('anon', 'public.weather_refresh_control', 'SELECT') AS pode_ler_controle,
  has_function_privilege('anon', 'public.claim_weather_refresh()', 'EXECUTE') AS pode_iniciar_atualizacao;
