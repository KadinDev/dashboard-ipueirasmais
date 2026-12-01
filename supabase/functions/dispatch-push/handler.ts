type Config = { supabaseUrl: string; serviceRoleKey: string; cronSecret: string; expoAccessToken?: string };
type Delivery = { id: string; expo_push_token: string };
type Receipt = { id: string; ticket_id: string };
type Claim = { lease: string; campaign_id: string | null; message: unknown; deliveries: Delivery[]; receipts: Receipt[] };
type Result = { id: string; status: "ok" | "error" | "retry" | "waiting"; ticket_id?: string; error?: string };
type Fetcher = typeof fetch;
const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const token = /^(ExponentPushToken|ExpoPushToken)\[[A-Za-z0-9_-]{1,200}\]$/;
const record = (value: unknown): Record<string, unknown> => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};

export function pushData(message: unknown, campaignId: string) {
  const m = record(message);
  const supported = ["alert","news","event","company","promotion","job","city_update","cityUpdate"];
  const valid = typeof m.entity_type === "string" && supported.includes(m.entity_type) && typeof m.entity_id === "string" && uuid.test(m.entity_id);
  return { campaign_id: campaignId, entity_type: valid ? m.entity_type : "none", entity_id: valid ? m.entity_id : null };
}
function errorCode(value: unknown): string {
  const error = record(record(value).details).error;
  // Never persist provider messages: these can contain device tokens.
  return typeof error === "string" && /^[A-Za-z0-9_]{1,80}$/.test(error) ? error : "ProviderRejected";
}
export function createPushHandler(config: Config, fetcher: Fetcher = fetch) {
  async function rpc(name: string, args: unknown) {
    const response = await fetcher(`${config.supabaseUrl}/rest/v1/rpc/${name}`, {
      method: "POST", headers: { apikey: config.serviceRoleKey, Authorization: `Bearer ${config.serviceRoleKey}`, "Content-Type": "application/json" },
      body: JSON.stringify(args), signal: AbortSignal.timeout(15000),
    });
    if (!response.ok) throw Error("DatabaseUnavailable");
    return response.json();
  }
  async function expo(path: string, body: unknown) {
    return fetcher(`https://exp.host/--/api/v2/push/${path}`, {
      method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json", ...(config.expoAccessToken ? { Authorization: `Bearer ${config.expoAccessToken}` } : {}) },
      body: JSON.stringify(body), signal: AbortSignal.timeout(10000),
    });
  }
  return async (request: Request): Promise<Response> => {
    if (request.method !== "POST") return reply(405, { error: "MethodNotAllowed" });
    if (config.cronSecret.length<32 || !config.supabaseUrl || !config.serviceRoleKey) return reply(503, { error: "WorkerNotConfigured" });
    if (request.headers.get("x-push-cron-secret") !== config.cronSecret) return reply(401, { error: "Unauthorized" });
    let claim: Claim | null = null;
    const results: Result[] = [];
    const receipts: Result[] = [];
    try {
      claim = await rpc("claim_push_dispatch", {}) as Claim | null;
      if (!claim) return reply(200, { status: "busy" });
      if (!uuid.test(claim.lease) || !Array.isArray(claim.deliveries) || claim.deliveries.length>100 || !Array.isArray(claim.receipts) || claim.receipts.length>100) throw Error("InvalidClaim");
      const message = record(claim.message);
      if (claim.deliveries.length) {
        const validMessage = typeof message.title === "string" && message.title.trim().length>0 && typeof message.body === "string" && message.body.trim().length>0 && claim.campaign_id && uuid.test(claim.campaign_id);
        const valid = claim.deliveries.filter((delivery) => uuid.test(delivery.id) && token.test(delivery.expo_push_token));
        const payload = valid.map((delivery) => ({ to: delivery.expo_push_token, title: message.title, body: message.body,
          channelId: "updates", sound: "default", ttl: 3600, data: pushData(message, claim!.campaign_id!) }));
        if (!validMessage || new TextEncoder().encode(JSON.stringify(payload[0] ?? {})).length>4096 || valid.length!==claim.deliveries.length) {
          results.push(...claim.deliveries.map((delivery) => ({ id: delivery.id, status: "error" as const, error: "InvalidPayload" })));
        } else {
          try {
            const response = await expo("send", payload);
            if (!response.ok) {
              results.push(...valid.map((delivery) => ({ id: delivery.id, status: response.status===429 || response.status>=500 ? "retry" as const : "error" as const, error: `ExpoHTTP${response.status}` })));
            } else {
              const body = record(await response.json());
              const tickets = body.data;
              if (!Array.isArray(tickets) || tickets.length!==valid.length) throw Error("InvalidTickets");
              tickets.forEach((ticket: unknown, index: number) => {
                const t = record(ticket);
                if (t.status==="ok" && typeof t.id==="string" && t.id.length<=200) results.push({ id: valid[index].id, status: "ok", ticket_id: t.id });
                else {
                  const code = errorCode(t);
                  results.push({ id: valid[index].id, status: code==="MessageRateExceeded" ? "retry" : "error", error: code });
                }
              });
            }
          } catch {
            results.splice(0, results.length, ...valid.map((delivery) => ({ id: delivery.id, status: "error" as const, error: "DeliveryUnknown" })));
          }
        }
      }
      if (claim.receipts.length) {
        try {
          const response = await expo("getReceipts", { ids: claim.receipts.map((item) => item.ticket_id) });
          if (!response.ok) throw Error("ReceiptsUnavailable");
          const data = record(record(await response.json()).data);
          for (const item of claim.receipts) {
            const receipt = record(data[item.ticket_id]);
            receipts.push({ id: item.id, status: receipt.status==="ok" ? "ok" : receipt.status==="error" ? "error" : "waiting",
              ...(receipt.status==="error" ? { error: errorCode(receipt) } : {}) });
          }
        } catch { receipts.push(...claim.receipts.map((item) => ({ id: item.id, status: "waiting" as const }))); }
      }
      await rpc("complete_push_dispatch", { p_lease: claim.lease, p_campaign_id: claim.campaign_id, p_results: results, p_receipts: receipts });
      return reply(200, { status: "processed", attempted: results.length, accepted: results.filter((item)=>item.status==="ok").length, receipts: receipts.length });
    } catch {
      // Lease recovery records uncertain sends without silently resending them.
      return reply(503, { error: "PushWorkerFailed" });
    }
  };
}
