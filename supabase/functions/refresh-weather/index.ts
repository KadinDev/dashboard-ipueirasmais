import { createWeatherHandler } from "./handler.ts";

Deno.serve(createWeatherHandler({
  supabaseUrl: Deno.env.get("SUPABASE_URL") ?? "",
  serviceRoleKey: Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "",
  weatherApiKey: Deno.env.get("WEATHERAPI_KEY") ?? "",
  cronSecret: Deno.env.get("WEATHER_CRON_SECRET") ?? "",
}));
