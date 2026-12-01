# Dispatch push campaigns

This function sends the existing dashboard's pending campaigns through Expo.
It does not change the Home bell or create internal notifications.

## Deploy in order

1. Run migration `025_push_dispatch_worker.sql` in the project's SQL Editor.
   It depends on migration 011. It does not send messages or create a cron job.
   Do not delete the existing pending test campaign.
2. Generate a new random secret (32–256 characters), independent of the Weather
   secret. Save the SAME value in Edge Functions Secrets as `PUSH_CRON_SECRET`
   and Supabase Vault as `push_cron_secret`. Do not commit or send the secret in chat.
   `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` are built-in Edge secrets.
   The Firebase service-account JSON remains in EAS; this function does not use it.
3. Deploy the function named exactly `dispatch-push`. With Supabase CLI use
   `supabase functions deploy dispatch-push --no-verify-jwt --project-ref jtszchxdlbcrpqabpims`.
   Alternatively run `node scripts/build-push-dashboard.mjs` and paste the ENTIRE
   generated `supabase/deploy/dispatch-push.ts` into the dashboard function's
   `index.ts`. Disable the platform's legacy JWT check; the handler REQUIRES the
   `x-push-cron-secret` header and fails closed without its secret.
4. If Expo push access-token security is enabled on the EAS project, set
   `EXPO_ACCESS_TOKEN` in Edge Secrets. Otherwise leave it unset. No private
   Firebase keys or service-role keys belong in the React app/dashboard frontend.
5. Run `026_schedule_push_dispatch.sql` ONLY when ready to dispatch ALL due pending
   campaigns. This enables a cron every minute and sends to all enabled registered
   Android/iOS tokens of each campaign's city. Existing pending campaigns WILL be
   picked up. A shared lease ensures one worker at a time. No admin page need stay open.
6. Verify campaign counts, per-device delivery rows and Expo receipts. A campaign
   with zero valid enabled devices fails as `NoRegisteredDevices`.

## Semantics and operating limits

- Snapshot and deduplicate devices by Expo token once per campaign; newly
  installed devices receive subsequent campaigns, not old ones. Recheck enabled
  registration before sending unsent rows. Cancelling stops unsent future batches;
  it cannot recall a batch already submitted to Expo.
- One batch of up to 100 sends plus 100 receipt checks per invocation. With the
  minute scheduler, 500 registered devices take about 5 worker runs. Do not reduce
  cron intervals or add concurrent schedules without revisiting provider limits.
- `success_count` initially means Expo accepted the message, not confirmed display
  on the phone. Receipt failures subsequently adjust counts. A partially successful
  campaign is `sent` with a nonzero failure count; inspect delivery errors.
- `audience` currently labels the campaign; all three audience values target all
  enabled devices in that city. There is no per-category subscription model in the
  current app. Billing metadata is not used as a notification-delivery permission.
- Provider HTTP 429/5xx and individual MessageRateExceeded errors use exponential
  queue backoff, maximum 3 attempts. A network timeout or malformed success reply
  is `DeliveryUnknown`: do not resend automatically, as Expo may have accepted it.
  Expo/FCM themselves do not guarantee exactly-once delivery.
- A worker lease expires in 90 seconds. Recovery marks unfinished submissions as
  uncertain failure instead of resending. A failing completion RPC may therefore
  lose delivery confirmation but cannot silently requeue accepted messages.
- Check Expo receipts after 15 minutes, retry missing receipts every 5 minutes up
  to 24 hours. DeviceNotRegistered disables the matching token, including duplicate
  old installation rows. Other errors do not disable valid devices.
- Database access uses service_role only inside the Edge Function. Queue RPCs are
  denied to anon/authenticated; neither token lists nor cron secrets are returned.
- Each minute invocation performs a small DB claim even with no campaigns;
  about 43,200 invocations/month for a 30-day month, subject to Supabase plan quotas.
  There is no additional polling by app users and no paid push provider required.
- After database/Edge outages, examine `cron.job_run_details`, `net._http_response`
  and sanitized delivery error codes. Never log provider bodies or bearer tokens.

## Verification

- `node --test supabase/functions/dispatch-push/handler.test.ts`
- `PGLITE_MODULE=<temporary PGlite dist/index.js> node supabase/functions/dispatch-push/sql.test.mjs`
- Type-check handler with TypeScript DOM/ES2022 libraries; build dashboard with npm run build.
- Final acceptance is real device receipt/tap with app foreground/background/cold,
  supported destinations and no destination. Mocked Expo responses and embedded
  PostgreSQL tests do not prove credentials or phone delivery.

## Read-only production diagnostics

```sql
select id,title,send_status,target_count,success_count,failure_count,error_message
from public.push_campaigns order by created_at desc limit 10;
select campaign_id,status,count(*) from public.push_deliveries
group by campaign_id,status order by campaign_id,status;
select jobname,schedule,active from cron.job where jobname='ipueiras-push-dispatch';
```
