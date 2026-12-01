-- Apply only AFTER deploying dispatch-push and storing the SAME secret in
-- Edge Function secret PUSH_CRON_SECRET and Vault entry push_cron_secret.
begin;
create extension if not exists pg_cron;
create extension if not exists pg_net with schema extensions;
do $$ begin
  if not exists(select 1 from vault.decrypted_secrets where name='push_cron_secret'
    and char_length(decrypted_secret) between 32 and 256) then
    raise exception 'Configure push_cron_secret in Vault first';
  end if;
end $$;
select cron.schedule('ipueiras-push-dispatch','* * * * *',$job$
  select net.http_post(
    url := 'https://jtszchxdlbcrpqabpims.supabase.co/functions/v1/dispatch-push',
    headers := jsonb_build_object('Content-Type','application/json','x-push-cron-secret',
      (select decrypted_secret from vault.decrypted_secrets where name='push_cron_secret' limit 1)),
    body := '{}'::jsonb, timeout_milliseconds := 45000
  );
$job$);
commit;
