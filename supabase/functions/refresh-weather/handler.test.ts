import { test } from "node:test";
import assert from "node:assert/strict";
import { createWeatherHandler, parseProviderResponse } from "./handler.ts";

const config = { supabaseUrl: "https://test.supabase.co", serviceRoleKey: "server-only",
  weatherApiKey: "provider-only", cronSecret: "test-cron-secret-with-at-least-32-characters" };
const token = "11111111-1111-4111-8111-111111111111";
const payload = () => ({ current: { temp_c: 30, last_updated_epoch: Math.floor(Date.now() / 1000),
  is_day: 1, condition: { code: 1003, text: "Parcialmente nublado" } } });
const request = (secret = config.cronSecret, method = "POST") => new Request("https://test/refresh-weather", {
  method, headers: { "x-weather-cron-secret": secret },
});
const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

test("rejects unauthorized requests before database or provider access", async () => {
  let calls = 0;
  const handler = createWeatherHandler(config, async () => { calls++; throw Error("unexpected"); });
  assert.equal((await handler(request("bad-secret"))).status, 401);
  assert.equal((await handler(request("", "GET"))).status, 405);
  assert.equal(calls, 0);
});
test("rejects incomplete server configuration", async () => {
  const handler = createWeatherHandler({ ...config, weatherApiKey: "" }, async () => { throw Error("unexpected"); });
  assert.equal((await handler(request())).status, 503);
});
test("skips fresh or locked cache without calling WeatherAPI", async () => {
  const urls: string[] = [];
  const handler = createWeatherHandler(config, async (url) => { urls.push(String(url)); return reply(null); });
  assert.deepEqual(await (await handler(request())).json(), { status: "skipped" });
  assert.equal(urls.length, 1);
  assert.ok(urls[0].endsWith("/claim_weather_refresh"));
});
test("one authorized refresh makes one upstream call and stores normalized data", async () => {
  const calls: { url: string; init?: RequestInit }[] = [];
  const handler = createWeatherHandler(config, async (url, init) => {
    calls.push({ url: String(url), init });
    if (String(url).endsWith("/claim_weather_refresh")) return reply(token);
    if (String(url).startsWith("https://api.weatherapi.com/")) return reply(payload());
    return reply(null);
  });
  const response = await handler(request());
  assert.equal(response.status, 200);
  assert.equal(calls.length, 3);
  const upstream = new URL(calls[1].url);
  assert.equal(upstream.searchParams.get("q"), "-4.543,-40.717");
  const saved = JSON.parse(calls[2].init?.body as string);
  assert.equal(saved.p_token, token);
  assert.equal(saved.p_temperature_c, 30);
  assert.equal(saved.p_is_day, true);
  assert.equal(JSON.stringify(saved).includes("provider-only"), false);
  assert.equal((await response.text()).includes("server-only"), false);
});
for (const mode of ["provider-http", "provider-network", "invalid-payload", "database-write"] as const) {
  test(`${mode}: keeps previous data and releases only the claimed lease`, async () => {
    const calls: string[] = [];
    const handler = createWeatherHandler(config, async (url) => {
      const name = String(url); calls.push(name);
      if (name.endsWith("/claim_weather_refresh")) return reply(token);
      if (name.startsWith("https://api.weatherapi.com/")) {
        if (mode === "provider-http") return reply({}, 429);
        if (mode === "provider-network") throw Error("URL with provider-only");
        return reply(mode === "invalid-payload" ? {} : payload());
      }
      if (name.endsWith("/complete_weather_refresh") && mode === "database-write") return reply({}, 503);
      return reply(null);
    });
    const response = await handler(request());
    assert.equal(response.status, 503);
    assert.ok(calls.at(-1)?.endsWith("/fail_weather_refresh"));
    assert.equal((await response.text()).includes("provider-only"), false);
    assert.equal(calls.filter(url => url.startsWith("https://api.weatherapi.com/")).length, 1);
  });
}
test("validates finite values, dates, condition text and day/night before saving", () => {
  assert.equal(parseProviderResponse(payload()).p_temperature_c, 30);
  for (const current of [{ ...payload().current, temp_c: NaN },
    { ...payload().current, last_updated_epoch: 1 },
    { ...payload().current, is_day: 3 },
    { ...payload().current, condition: { text: "", code: 1000 } }]) {
    assert.throws(() => parseProviderResponse({ current }));
  }
});
