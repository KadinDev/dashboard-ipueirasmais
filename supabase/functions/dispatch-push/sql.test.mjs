// Run with a temporary @electric-sql/pglite installation; no production access.
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
const modulePath = process.env.PGLITE_MODULE;
if (!modulePath) throw new Error('Set PGLITE_MODULE to the installed PGlite index.js');
const { PGlite } = await import(pathToFileURL(modulePath).href);
const db = new PGlite();
await db.exec(`
create role anon; create role authenticated; create role service_role;
create type public.entity_kind as enum ('company','event','news','alert','promotion','job','city_update');
create type public.payment_status as enum ('pending','paid','overdue','cancelled','refunded');
create table public.cities(id uuid primary key,slug text);
create table public.notifications(id uuid primary key);
create function public.is_admin() returns boolean language sql as 'select false';
create function public.set_updated_at() returns trigger language plpgsql as $$ begin new.updated_at=now();return new;end; $$;
`);
await db.exec(readFileSync(new URL('../../migrations/011_push_notifications.sql',import.meta.url),'utf8'));
const migration = readFileSync(new URL('../../migrations/025_push_dispatch_worker.sql',import.meta.url),'utf8');
await db.exec(migration);
await db.exec(migration); // Reapplying must be safe.
const query = async(sql,args=[]) => (await db.query(sql,args)).rows;
const city='11111111-1111-4111-8111-111111111111';
const campaign='22222222-2222-4222-8222-222222222222';
await db.query('insert into public.cities values($1,\'ipueiras\')',[city]);
await db.query(`insert into public.push_tokens(city_id,installation_id,expo_push_token,platform)
select $1,n::text,'ExpoPushToken[test'||n||']','android' from generate_series(1,101) n`,[city]);
await db.query(`insert into public.push_tokens(city_id,installation_id,expo_push_token,platform) values($1,'duplicate','ExpoPushToken[test1]','android')`,[city]);
await db.query(`insert into public.push_campaigns(id,city_id,title,body,send_status) values($1,$2,'Test','Body','pending')`,[campaign,city]);
const claim=async()=> (await query('select public.claim_push_dispatch() as claim'))[0].claim;
const finish=async(c,results,receipts=[])=> db.query('select public.complete_push_dispatch($1,$2,$3::jsonb,$4::jsonb)',[c.lease,c.campaign_id,JSON.stringify(results),JSON.stringify(receipts)]);
let batch=await claim();
assert.equal(batch.deliveries.length,100);
assert.equal((await query('select target_count from public.push_campaigns'))[0].target_count,101);
assert.equal(await claim(),null,'global lease excludes concurrent worker');
await finish(batch,batch.deliveries.map((d,i)=>({id:d.id,status:'ok',ticket_id:`ticket-${i}`})));
batch=await claim();assert.equal(batch.deliveries.length,1);
const invalidToken=batch.deliveries[0].expo_push_token;
await finish(batch,[{id:batch.deliveries[0].id,status:'error',error:'DeviceNotRegistered'}]);
let state=(await query('select * from public.push_campaigns'))[0];
assert.equal(state.send_status,'sent');assert.equal(state.success_count,100);assert.equal(state.failure_count,1);
assert.ok((await query('select enabled from public.push_tokens where expo_push_token=$1',[invalidToken])).every(r=>r.enabled===false));
batch=await claim();assert.equal(batch.campaign_id,null);await finish(batch,[]);
assert.equal((await query('select count(*)::int as n from public.push_deliveries'))[0].n,101,'no duplicate send after completion');

// Receipt failure disables all registrations of the same stale token.
await db.exec(`update public.push_deliveries set submitted_at=now()-interval '20 minutes',next_attempt_at=now()-interval '1 minute' where status='sent';`);
batch=await claim();assert.equal(batch.receipts.length,100);
await finish(batch,[],batch.receipts.map((r,i)=>({id:r.id,status:i===0?'error':'ok',...(i===0?{error:'DeviceNotRegistered'}:{})})));
state=(await query('select * from public.push_campaigns'))[0];assert.equal(state.success_count,99);assert.equal(state.failure_count,2);

// An interrupted request is never silently resent.
const second='33333333-3333-4333-8333-333333333333';
await db.query(`insert into public.push_campaigns(id,city_id,title,body,send_status) values($1,$2,'Next','Body','pending')`,[second,city]);
const lost=await claim();assert.ok(lost.deliveries.length>0);
await db.exec(`update public.push_worker_lock set expires_at=now()-interval '1 second'`);
const recovered=await claim();assert.equal(recovered.deliveries.length,0);
await assert.rejects(()=>finish(lost,[]),/Expired worker lease/);
await finish(recovered,[]);
assert.equal((await query('select send_status from public.push_campaigns where id=$1',[second]))[0].send_status,'failed');

// Future schedules and zero recipients.
await db.query(`insert into public.push_campaigns(city_id,title,body,send_status,scheduled_at) values($1,'Future','Body','pending',now()+interval '1 day')`,[city]);
batch=await claim();assert.equal(batch.campaign_id,null);await finish(batch,[]);
await db.exec('update public.push_tokens set enabled=false');
await db.query(`insert into public.push_campaigns(city_id,title,body,send_status) values($1,'No devices','Body','pending')`,[city]);
batch=await claim();await finish(batch,[]);
assert.equal((await query(`select error_message from public.push_campaigns where title='No devices'`))[0].error_message,'NoRegisteredDevices');
// Bounded retries with no duplicate snapshot entries.
await db.exec(`update public.push_tokens set enabled=true where installation_id='5'`);
const retryCampaign='44444444-4444-4444-8444-444444444444';
await db.query(`insert into public.push_campaigns(id,city_id,title,body,send_status) values($1,$2,'Retry','Body','pending')`,[retryCampaign,city]);
for(let attempt=1;attempt<=3;attempt++) {
  batch=await claim();assert.equal(batch.campaign_id,retryCampaign);assert.equal(batch.deliveries.length,1);
  await finish(batch,[{id:batch.deliveries[0].id,status:'retry',error:'ExpoHTTP429'}]);
  if(attempt<3) {
    const blocked=await claim();assert.equal(blocked.campaign_id,null);await finish(blocked,[]);
    await db.query(`update public.push_deliveries set next_attempt_at=now()-interval '1 second' where campaign_id=$1`,[retryCampaign]);
  }
}
assert.equal((await query('select send_status from public.push_campaigns where id=$1',[retryCampaign]))[0].send_status,'failed');
assert.equal((await query('select attempts from public.push_deliveries where campaign_id=$1',[retryCampaign]))[0].attempts,3);
// Resetting a terminal campaign cannot add newly registered recipients.
await db.query(`insert into public.push_tokens(city_id,installation_id,expo_push_token,platform) values($1,'late','ExpoPushToken[late]','android')`,[city]);
await db.query(`update public.push_campaigns set send_status='pending' where id=$1`,[retryCampaign]);
batch=await claim();assert.equal(batch.deliveries.length,0);await finish(batch,[]);
assert.equal((await query('select target_count from public.push_campaigns where id=$1',[retryCampaign]))[0].target_count,1);
for(const role of ['anon','authenticated']) {
  const row=(await query(`select has_function_privilege($1,'public.claim_push_dispatch()','EXECUTE') as allowed`,[role]))[0];
  assert.equal(row.allowed,false);
}
assert.equal((await query(`select has_function_privilege('service_role','public.claim_push_dispatch()','EXECUTE') as allowed`))[0].allowed,true);
await db.close();
console.log('SQL integration passed: migration reapply, deduplicated 101-device snapshot, batches, lease exclusion/recovery, receipts, scheduling, no devices and privileges.');
