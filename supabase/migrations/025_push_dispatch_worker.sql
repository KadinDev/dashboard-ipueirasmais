-- Queue worker: only service_role may claim/complete dispatches.
begin;
alter table public.push_deliveries add column if not exists attempts integer not null default 0;
alter table public.push_deliveries add column if not exists next_attempt_at timestamptz not null default now();
alter table public.push_deliveries add column if not exists submitted_at timestamptz;
alter table public.push_deliveries drop constraint if exists push_deliveries_status_check;
alter table public.push_deliveries add constraint push_deliveries_status_check
  check (status in ('pending','sending','sent','failed','receipt_ok','receipt_failed'));
-- Do not silently deduplicate historic data. Resolve duplicates before applying.
create unique index if not exists push_deliveries_campaign_token_unique
  on public.push_deliveries(campaign_id, expo_push_token);
create index if not exists push_deliveries_queue_idx on public.push_deliveries(status,next_attempt_at);

create table if not exists public.push_worker_lock (
  singleton boolean primary key default true check(singleton),
  lease uuid, expires_at timestamptz not null default '-infinity'
);
insert into public.push_worker_lock(singleton) values(true) on conflict do nothing;
alter table public.push_worker_lock enable row level security;
revoke all on public.push_worker_lock from anon, authenticated;

create or replace function public.claim_push_dispatch()
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_lease uuid := gen_random_uuid();
  v_campaign public.push_campaigns%rowtype;
  v_batch jsonb := '[]';
  v_receipts jsonb := '[]';
begin
  perform 1 from public.push_worker_lock where singleton and expires_at <= now() for update skip locked;
  if not found then return null; end if;
  update public.push_worker_lock set lease=v_lease, expires_at=now()+interval '90 seconds' where singleton;

  -- Expired worker might have submitted messages. Never automatically resend.
  update public.push_deliveries set status='failed', error_message='DeliveryUnknown: worker interrupted; no automatic resend'
    where status='sending';
  -- Stop unsent work for campaigns cancelled by an administrator.
  update public.push_deliveries d set status='failed', error_message='CampaignCancelled'
    from public.push_campaigns c where c.id=d.campaign_id and c.send_status='cancelled' and d.status='pending';

  select c.* into v_campaign from public.push_campaigns c
  where c.send_status in ('pending','sending')
    and (c.scheduled_at is null or c.scheduled_at<=now())
    and (c.send_status='pending' or not exists(select 1 from public.push_deliveries d where d.campaign_id=c.id and d.status='pending')
      or exists(select 1 from public.push_deliveries d where d.campaign_id=c.id and d.status='pending' and d.next_attempt_at<=now()))
  order by c.created_at limit 1 for update skip locked;

  if v_campaign.id is not null then
    if v_campaign.send_status='pending' and v_campaign.provider_response is null then
      insert into public.push_deliveries(campaign_id,push_token_id,expo_push_token)
      select v_campaign.id,t.id,t.expo_push_token from (
        select distinct on (expo_push_token) id,expo_push_token from public.push_tokens
        where city_id=v_campaign.city_id and enabled and platform in ('android','ios')
          and expo_push_token ~ '^(ExponentPushToken|ExpoPushToken)\[[A-Za-z0-9_-]{1,200}\]$'
        order by expo_push_token,last_seen_at desc,id
      ) t on conflict (campaign_id,expo_push_token) do nothing;
      update public.push_campaigns set send_status='sending', error_message=null,
        provider_response=jsonb_build_object('title',title,'body',body,'entity_type',entity_type,'entity_id',entity_id),
        target_count=(select count(*) from public.push_deliveries where campaign_id=v_campaign.id)
        where id=v_campaign.id returning * into v_campaign;
    end if;
    -- A revoked/rotated token must not be sent from an old snapshot.
    update public.push_deliveries d set status='failed',error_message='RegistrationDisabledOrChanged'
    where d.campaign_id=v_campaign.id and d.status='pending' and not exists (
      select 1 from public.push_tokens t where t.city_id=v_campaign.city_id and t.enabled and t.expo_push_token=d.expo_push_token
    );
    with picked as (
      select id from public.push_deliveries where campaign_id=v_campaign.id and status='pending' and next_attempt_at<=now()
      order by created_at,id limit 100 for update skip locked
    ), claimed as (
      update public.push_deliveries d set status='sending',attempts=attempts+1 from picked p where d.id=p.id
      returning d.id,d.expo_push_token
    ) select coalesce(jsonb_agg(to_jsonb(claimed)),'[]') into v_batch from claimed;
  end if;

  select coalesce(jsonb_agg(to_jsonb(r)),'[]') into v_receipts from (
    select id,ticket_id from public.push_deliveries where status='sent' and ticket_id is not null
      and coalesce(submitted_at,created_at)<=now()-interval '15 minutes' and next_attempt_at<=now()
    order by next_attempt_at,id limit 100
  ) r;
  return jsonb_build_object('lease',v_lease,'campaign_id',v_campaign.id,
    'message',v_campaign.provider_response,'deliveries',v_batch,'receipts',v_receipts);
end;
$$;

create or replace function public.complete_push_dispatch(p_lease uuid,p_campaign_id uuid,p_results jsonb,p_receipts jsonb)
returns void language plpgsql security definer set search_path = '' as $$
declare
  v_item jsonb;
  v_delivery public.push_deliveries%rowtype;
  v_campaign_id uuid;
  v_target integer; v_success integer; v_failure integer; v_pending integer;
begin
  perform 1 from public.push_worker_lock where singleton and lease=p_lease and expires_at>now() for update;
  if not found then raise exception 'Expired worker lease'; end if;
  if jsonb_typeof(p_results)<>'array' or jsonb_array_length(p_results)>100
    or jsonb_typeof(p_receipts)<>'array' or jsonb_array_length(p_receipts)>100 then raise exception 'Invalid batch'; end if;
  for v_item in select value from jsonb_array_elements(p_results) loop
    select * into v_delivery from public.push_deliveries where id=(v_item->>'id')::uuid
      and campaign_id=p_campaign_id and status='sending' for update;
    if not found then continue; end if;
    if v_item->>'status'='ok' and length(v_item->>'ticket_id') between 1 and 200 then
      update public.push_deliveries set status='sent',ticket_id=v_item->>'ticket_id',error_message=null,
        submitted_at=now(),next_attempt_at=now()+interval '15 minutes' where id=v_delivery.id;
    elsif v_item->>'status'='retry' and v_delivery.attempts<3 then
      update public.push_deliveries set status='pending',error_message=left(v_item->>'error',200),
        next_attempt_at=now()+make_interval(secs => (60*power(2,v_delivery.attempts))::integer) where id=v_delivery.id;
    else
      update public.push_deliveries set status='failed',error_message=left(coalesce(v_item->>'error','UnknownError'),200) where id=v_delivery.id;
    end if;
    if v_item->>'error'='DeviceNotRegistered' then
      update public.push_tokens set enabled=false where expo_push_token=v_delivery.expo_push_token;
    end if;
  end loop;
  -- Missing results must never put an ambiguous dispatch back on the queue.
  update public.push_deliveries set status='failed',error_message='DeliveryUnknown: missing result; no automatic resend'
    where campaign_id=p_campaign_id and status='sending';
  for v_item in select value from jsonb_array_elements(p_receipts) loop
    select * into v_delivery from public.push_deliveries where id=(v_item->>'id')::uuid and status='sent' for update;
    if not found then continue; end if;
    if v_item->>'status' in ('ok','error') then
      update public.push_deliveries set status=case when v_item->>'status'='ok' then 'receipt_ok' else 'receipt_failed' end,
        error_message=left(v_item->>'error',200),receipt=jsonb_build_object('status',v_item->>'status','error',v_item->>'error')
        where id=v_delivery.id;
      if v_item->>'error'='DeviceNotRegistered' then
        update public.push_tokens set enabled=false where expo_push_token=v_delivery.expo_push_token;
      end if;
    elsif coalesce(v_delivery.submitted_at,v_delivery.created_at)<now()-interval '24 hours' then
      update public.push_deliveries set status='receipt_failed',error_message='ReceiptUnavailableAfter24Hours' where id=v_delivery.id;
    else
      update public.push_deliveries set next_attempt_at=now()+interval '5 minutes' where id=v_delivery.id;
    end if;
  end loop;
  for v_campaign_id in
    select distinct id from public.push_campaigns where id=p_campaign_id or id in (
      select campaign_id from public.push_deliveries where id in (select (value->>'id')::uuid from jsonb_array_elements(p_receipts))
    )
  loop
    select count(*),count(*) filter(where status in ('sent','receipt_ok')),
      count(*) filter(where status in ('failed','receipt_failed')),count(*) filter(where status in ('pending','sending'))
      into v_target,v_success,v_failure,v_pending from public.push_deliveries where campaign_id=v_campaign_id;
    update public.push_campaigns set target_count=v_target,success_count=v_success,failure_count=v_failure,
      send_status=case when v_pending>0 then 'sending' when v_success>0 then 'sent' else 'failed' end,
      sent_at=case when v_pending=0 then coalesce(sent_at,now()) else sent_at end,
      error_message=case when v_target=0 then 'NoRegisteredDevices' when v_failure>0 then 'See push_deliveries for provider errors' else null end
    where id=v_campaign_id and send_status<>'cancelled';
  end loop;
  update public.push_worker_lock set lease=null,expires_at=now() where singleton and lease=p_lease;
end;
$$;
revoke all on function public.claim_push_dispatch() from public,anon,authenticated;
revoke all on function public.complete_push_dispatch(uuid,uuid,jsonb,jsonb) from public,anon,authenticated;
grant execute on function public.claim_push_dispatch() to service_role;
grant execute on function public.complete_push_dispatch(uuid,uuid,jsonb,jsonb) to service_role;
commit;
