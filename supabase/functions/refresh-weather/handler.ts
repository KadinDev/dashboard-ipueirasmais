type Config = {
  supabaseUrl: string;
  serviceRoleKey: string;
  weatherApiKey: string;
  cronSecret: string;
};
type Fetcher = typeof fetch;
type Observation = {
  p_temperature_c: number;
  p_description: string;
  p_condition_code: number;
  p_is_day: boolean;
  p_observed_at: string;
};

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw Error("invalid weather");
  return value as Record<string, unknown>;
}

export function parseProviderResponse(payload: unknown, now = Date.now()): Observation {
  const current = record(record(payload).current);
  const condition = record(current.condition);
  const temperature = current.temp_c;
  const epoch = current.last_updated_epoch;
  const description = condition.text;
  const code = condition.code;
  if (typeof temperature !== "number" || !Number.isFinite(temperature) || temperature < -100 || temperature > 70 ||
    typeof epoch !== "number" || !Number.isInteger(epoch) ||
    epoch * 1000 < now - 86_400_000 || epoch * 1000 > now + 300_000 ||
    typeof description !== "string" || !description.trim() || description.trim().length > 200 ||
    typeof code !== "number" || !Number.isInteger(code) ||
    (current.is_day !== 0 && current.is_day !== 1)) throw Error("invalid weather");
  return {
    p_temperature_c: temperature, p_description: description.trim(),
    p_condition_code: code, p_is_day: current.is_day === 1,
    p_observed_at: new Date(epoch * 1000).toISOString(),
  };
}

async function matchesSecret(received: string, expected: string): Promise<boolean> {
  const hash = (value: string) => crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  const [a, b] = await Promise.all([hash(received), hash(expected)]);
  const x = new Uint8Array(a), y = new Uint8Array(b);
  let difference = 0;
  for (let i = 0; i < x.length; i++) difference |= x[i] ^ y[i];
  return difference === 0;
}

export function createWeatherHandler(config: Config, fetcher: Fetcher = fetch) {
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), {
    status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
  const rpc = async (name: string, body: unknown) => {
    const response = await fetcher(`${config.supabaseUrl}/rest/v1/rpc/${name}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", apikey: config.serviceRoleKey,
        Authorization: `Bearer ${config.serviceRoleKey}` },
      body: JSON.stringify(body), signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) throw Error("database unavailable");
    return response.status === 204 ? null : response.json();
  };
  return async (request: Request): Promise<Response> => {
    if (request.method !== "POST") return json(405, { error: "method not allowed" });
    if (!config.cronSecret || config.cronSecret.length < 32 || !config.weatherApiKey ||
      !config.serviceRoleKey || !config.supabaseUrl.startsWith("https://")) {
      return json(503, { error: "service not configured" });
    }
    const secret = request.headers.get("x-weather-cron-secret") ?? "";
    if (secret.length > 256 || !await matchesSecret(secret, config.cronSecret)) {
      return json(401, { error: "unauthorized" });
    }
    let token: string | null = null;
    try {
      const claimed = await rpc("claim_weather_refresh", {});
      if (claimed === null) return json(200, { status: "skipped" });
      if (typeof claimed !== "string" || !/^[0-9a-f-]{36}$/i.test(claimed)) throw Error("invalid lease");
      token = claimed;
      const url = new URL("https://api.weatherapi.com/v1/current.json");
      url.searchParams.set("key", config.weatherApiKey);
      url.searchParams.set("q", "-4.543,-40.717");
      url.searchParams.set("lang", "pt");
      url.searchParams.set("aqi", "no");
      const response = await fetcher(url, { signal: AbortSignal.timeout(10_000) });
      if (!response.ok) throw Error("provider unavailable");
      const observation = parseProviderResponse(await response.json());
      await rpc("complete_weather_refresh", { p_token: token, ...observation });
      return json(200, { status: "updated" });
    } catch {
      if (token) {
        try { await rpc("fail_weather_refresh", { p_token: token }); } catch { /* Lease expires independently. */ }
      }
      // Nunca devolver/logar URL da WeatherAPI, credenciais ou corpos privados.
      return json(503, { error: "weather refresh failed; previous cache preserved" });
    }
  };
}
