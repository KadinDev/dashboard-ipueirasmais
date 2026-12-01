import { test } from "node:test";
import assert from "node:assert/strict";
import { createPushHandler, pushData } from "./handler.ts";
const secret = "test-secret-longer-than-thirty-two-characters";
const config = { supabaseUrl: "https://test.supabase.co", serviceRoleKey: "server-only", cronSecret: secret };
const id = "11111111-1111-4111-8111-111111111111";
const campaign = "22222222-2222-4222-8222-222222222222";
const lease = "33333333-3333-4333-8333-333333333333";
const json = (value: unknown, status=200) => new Response(JSON.stringify(value), { status });
const request = (key=secret, method="POST") => new Request("https://test/dispatch-push", { method, headers: { "x-push-cron-secret": key } });
const claim = () => ({ lease, campaign_id: campaign, message: { title: "Title", body: "Body", entity_type: "news", entity_id: id }, deliveries: [{ id, expo_push_token: "ExpoPushToken[test]" }], receipts: [] as {id:string;ticket_id:string}[] });
function harness(initial: unknown = claim(), provider: (path:string,body:unknown)=>Response|Promise<Response> = () => json({ data: [{ status: "ok", id: "ticket" }] })) {
  const calls: {path:string;body:any}[] = [];
  const handler = createPushHandler(config, async (input, init) => {
    const path=String(input); const body=JSON.parse(String(init?.body)); calls.push({ path,body });
    if(path.endsWith("claim_push_dispatch")) return json(initial);
    if(path.endsWith("complete_push_dispatch")) return json(null);
    return provider(path,body);
  });
  return { handler,calls, result:()=>calls.find(item=>item.path.endsWith("complete_push_dispatch"))?.body };
}
test("rejects unauthorized and wrong methods before any database/provider access", async()=>{
  const {handler,calls}=harness();
  assert.equal((await handler(request("wrong"))).status,401);
  assert.equal((await handler(request(secret,"GET"))).status,405);
  assert.equal(calls.length,0);
});
test("fails closed when worker secret is missing",async()=>{
  const handler=createPushHandler({...config,cronSecret:""},async()=>{throw Error("unexpected")});
  assert.equal((await handler(request())).status,503);
});
test("busy workers do not dispatch",async()=>{
  const {handler,calls}=harness(null); assert.equal((await handler(request())).status,200); assert.equal(calls.length,1);
});
test("sends snapshot to Expo with app-compatible destination and channel",async()=>{
  const {handler,calls,result}=harness(); assert.equal((await handler(request())).status,200);
  const send=calls.find(item=>item.path.endsWith("/send"))!.body;
  assert.deepEqual(send[0].data,{campaign_id:campaign,entity_type:"news",entity_id:id});
  assert.equal(send[0].channelId,"updates"); assert.equal(send[0].to,"ExpoPushToken[test]");
  assert.deepEqual(result().p_results,[{id,status:"ok",ticket_id:"ticket"}]);
});
test("no destination maps to none",()=>{assert.deepEqual(pushData({},campaign),{campaign_id:campaign,entity_type:"none",entity_id:null});});
test("unsupported or malformed targets never become arbitrary URLs",()=>{
  for(const message of [{entity_type:"url",entity_id:id},{entity_type:"news",entity_id:"../"}]) assert.equal(pushData(message,campaign).entity_type,"none");
});
test("HTTP 429 and 503 use bounded queue retries",async()=>{
  for(const status of [429,503]) {const h=harness(claim(),()=>json({},status));await h.handler(request());assert.equal(h.result().p_results[0].status,"retry");}
});
test("permanent HTTP errors do not retry",async()=>{
  const h=harness(claim(),()=>json({},401));await h.handler(request());assert.equal(h.result().p_results[0].status,"error");
});
test("DeviceNotRegistered is recorded without token-bearing error text",async()=>{
  const h=harness(claim(),()=>json({data:[{status:"error",message:"private token",details:{error:"DeviceNotRegistered"}}]}));
  await h.handler(request());assert.equal(h.result().p_results[0].error,"DeviceNotRegistered");assert.ok(!JSON.stringify(h.result()).includes("private token"));
});
test("rate-limited individual ticket can retry",async()=>{
  const h=harness(claim(),()=>json({data:[{status:"error",details:{error:"MessageRateExceeded"}}]}));await h.handler(request());assert.equal(h.result().p_results[0].status,"retry");
});
test("network ambiguity is not automatically resent",async()=>{
  const h=harness(claim(),()=>{throw Error("timeout")});await h.handler(request());assert.equal(h.result().p_results[0].error,"DeliveryUnknown");assert.equal(h.result().p_results[0].status,"error");
});
test("malformed or incomplete ticket arrays fail safely",async()=>{
  const h=harness(claim(),()=>json({data:[]}));await h.handler(request());assert.equal(h.result().p_results[0].error,"DeliveryUnknown");
});
test("oversized messages never reach Expo",async()=>{
  const value=claim();value.message.body="x".repeat(5000);const h=harness(value);await h.handler(request());
  assert.ok(!h.calls.some(item=>item.path.endsWith("/send")));assert.equal(h.result().p_results[0].error,"InvalidPayload");
});
test("receipt errors flow back to database for token disabling",async()=>{
  const value=claim();value.deliveries=[];value.receipts=[{id,ticket_id:"ticket"}];
  const h=harness(value,()=>json({data:{ticket:{status:"error",details:{error:"DeviceNotRegistered"}}}}));
  await h.handler(request());assert.deepEqual(h.result().p_receipts,[{id,status:"error",error:"DeviceNotRegistered"}]);
});
test("missing or temporarily unavailable receipts remain waiting",async()=>{
  const value=claim();value.deliveries=[];value.receipts=[{id,ticket_id:"ticket"}];
  const h=harness(value,()=>json({},503));await h.handler(request());assert.equal(h.result().p_receipts[0].status,"waiting");
});
test("batches larger than 100 are rejected before provider access",async()=>{
  const value=claim();value.deliveries=Array.from({length:101},()=>value.deliveries[0]);const h=harness(value);assert.equal((await h.handler(request())).status,503);
  assert.ok(!h.calls.some(item=>item.path.includes("exp.host")));
});
