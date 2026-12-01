import { createPushHandler } from "./handler.ts";

Deno.serve(createPushHandler({
  supabaseUrl: Deno.env.get("SUPABASE_URL") ?? "",
  serviceRoleKey: Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "",
  cronSecret: Deno.env.get("PUSH_CRON_SECRET") ?? "",
  expoAccessToken: Deno.env.get("EXPO_ACCESS_TOKEN") || undefined,
}));
