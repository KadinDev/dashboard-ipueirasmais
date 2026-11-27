-- Reversao operacional: pausa somente este job e preserva o ultimo clima.
SELECT cron.unschedule(jobid) FROM cron.job WHERE jobname = 'ipueiras-weather-refresh';
