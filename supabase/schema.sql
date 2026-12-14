-- HeMo database: run once in the SQL editor of a new Supabase project.
-- First replace YOUR_PROJECT_REF with your project's ref. Then add the Vault secrets (see README).
-- Times for the daily summary and offline alerts are India time (Asia/Kolkata); change if needed.

-- ===== hemo_core_schema
create extension if not exists pgcrypto with schema extensions;

-- Devices ---------------------------------------------------------------
create table public.devices (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  name text not null,
  token_hash text not null unique,
  ntfy_topic text,
  created_at timestamptz not null default now(),
  last_seen timestamptz,
  offline_alerted boolean not null default false
);
create index devices_owner_idx on public.devices(owner_id);

-- Latest full state (one row per device, overwritten every push) --------
create table public.device_state (
  device_id uuid primary key references public.devices(id) on delete cascade,
  owner_id uuid not null references auth.users(id) on delete cascade,
  updated_at timestamptz not null default now(),
  state jsonb not null
);
create index device_state_owner_idx on public.device_state(owner_id);

-- Raw metrics (kept 7 days) ---------------------------------------------
create table public.metrics (
  id bigint generated always as identity primary key,
  device_id uuid not null references public.devices(id) on delete cascade,
  owner_id uuid not null references auth.users(id) on delete cascade,
  ts timestamptz not null default now(),
  cpu real, ram real, swap real, gpu real, cpu_temp real, gpu_temp real,
  net_rx real, net_tx real, battery real, plugged boolean, disk_used_pct real
);
create index metrics_device_ts_idx on public.metrics(device_id, ts desc);
create index metrics_owner_idx on public.metrics(owner_id);

-- Hourly rollups (kept ~13 months) --------------------------------------
create table public.metrics_hourly (
  device_id uuid not null references public.devices(id) on delete cascade,
  owner_id uuid not null references auth.users(id) on delete cascade,
  hour timestamptz not null,
  cpu_avg real, cpu_max real, ram_avg real, ram_max real, gpu_avg real,
  net_rx_avg real, net_tx_avg real, battery_avg real, samples int,
  primary key (device_id, hour)
);
create index metrics_hourly_owner_idx on public.metrics_hourly(owner_id);

-- Disk snapshots for growth trends ---------------------------------------
create table public.disk_snapshots (
  id bigint generated always as identity primary key,
  device_id uuid not null references public.devices(id) on delete cascade,
  owner_id uuid not null references auth.users(id) on delete cascade,
  ts timestamptz not null default now(),
  drives jsonb not null,
  folders jsonb not null
);
create index disk_snapshots_device_ts_idx on public.disk_snapshots(device_id, ts desc);
create index disk_snapshots_owner_idx on public.disk_snapshots(owner_id);

-- Power timeline (boot / shutdown / sleep / wake) ------------------------
create table public.power_events (
  device_id uuid not null references public.devices(id) on delete cascade,
  owner_id uuid not null references auth.users(id) on delete cascade,
  ts timestamptz not null,
  kind text not null,
  detail text,
  primary key (device_id, ts, kind)
);
create index power_events_owner_idx on public.power_events(owner_id);

-- Remote commands (fallback path when Tailscale is unavailable) ----------
create table public.commands (
  id uuid primary key default gen_random_uuid(),
  device_id uuid not null references public.devices(id) on delete cascade,
  owner_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  action text not null,
  args jsonb not null default '{}'::jsonb,
  status text not null default 'pending' check (status in ('pending','taken','done','failed','expired')),
  result text,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null default now() + interval '60 seconds',
  taken_at timestamptz,
  done_at timestamptz
);
create index commands_device_status_idx on public.commands(device_id, status);
create index commands_owner_idx on public.commands(owner_id);

-- Alerts log ---------------------------------------------------------------
create table public.alerts (
  id bigint generated always as identity primary key,
  device_id uuid not null references public.devices(id) on delete cascade,
  owner_id uuid not null references auth.users(id) on delete cascade,
  ts timestamptz not null default now(),
  kind text not null,
  message text not null
);
create index alerts_device_ts_idx on public.alerts(device_id, ts desc);
create index alerts_owner_idx on public.alerts(owner_id);

-- RLS: owners read their own rows; writes from the agent go through RPCs ---
alter table public.devices enable row level security;
alter table public.device_state enable row level security;
alter table public.metrics enable row level security;
alter table public.metrics_hourly enable row level security;
alter table public.disk_snapshots enable row level security;
alter table public.power_events enable row level security;
alter table public.commands enable row level security;
alter table public.alerts enable row level security;

create policy "owner reads devices" on public.devices for select to authenticated using ((select auth.uid()) = owner_id);
create policy "owner updates devices" on public.devices for update to authenticated using ((select auth.uid()) = owner_id) with check ((select auth.uid()) = owner_id);
create policy "owner deletes devices" on public.devices for delete to authenticated using ((select auth.uid()) = owner_id);

create policy "owner reads state" on public.device_state for select to authenticated using ((select auth.uid()) = owner_id);
create policy "owner reads metrics" on public.metrics for select to authenticated using ((select auth.uid()) = owner_id);
create policy "owner reads hourly" on public.metrics_hourly for select to authenticated using ((select auth.uid()) = owner_id);
create policy "owner reads disk" on public.disk_snapshots for select to authenticated using ((select auth.uid()) = owner_id);
create policy "owner reads power" on public.power_events for select to authenticated using ((select auth.uid()) = owner_id);
create policy "owner reads alerts" on public.alerts for select to authenticated using ((select auth.uid()) = owner_id);

create policy "owner reads commands" on public.commands for select to authenticated using ((select auth.uid()) = owner_id);
create policy "owner queues commands" on public.commands for insert to authenticated
  with check (
    (select auth.uid()) = owner_id
    and status = 'pending'
    and expires_at <= now() + interval '5 minutes'
    and exists (select 1 from public.devices d where d.id = device_id and d.owner_id = (select auth.uid()))
  );

-- Live updates to the dashboard
alter publication supabase_realtime add table public.device_state;
alter publication supabase_realtime add table public.commands;

-- ===== hemo_rpc_functions
create schema if not exists private;
revoke all on schema private from public, anon, authenticated;

-- Resolve a device from its secret token (only the sha256 hash is stored)
create or replace function private.device_for_token(p_token text)
returns public.devices
language sql stable security definer set search_path = ''
as $$
  select d.* from public.devices d
  where d.token_hash = encode(extensions.digest(p_token, 'sha256'), 'hex')
$$;

-- Dashboard: register a new device for the signed-in user, returns the secret token once
create or replace function public.create_device(p_name text)
returns jsonb
language plpgsql security definer set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_token text := encode(extensions.gen_random_bytes(24), 'hex');
  v_id uuid;
begin
  if v_uid is null then raise exception 'not signed in'; end if;
  if coalesce(trim(p_name), '') = '' then raise exception 'name required'; end if;
  insert into public.devices(owner_id, name, token_hash)
  values (v_uid, left(trim(p_name), 64), encode(extensions.digest(v_token, 'sha256'), 'hex'))
  returning id into v_id;
  return jsonb_build_object('device_id', v_id, 'token', v_token);
end $$;

-- Agent: heartbeat + live state + metrics row
create or replace function public.agent_push(p_token text, p_state jsonb, p_metrics jsonb default null)
returns jsonb
language plpgsql security definer set search_path = ''
as $$
declare d public.devices;
begin
  d := private.device_for_token(p_token);
  if d.id is null then raise exception 'invalid device token' using errcode = '28000'; end if;

  update public.devices set last_seen = now(), offline_alerted = false where id = d.id;

  insert into public.device_state(device_id, owner_id, updated_at, state)
  values (d.id, d.owner_id, now(), p_state)
  on conflict (device_id) do update set state = excluded.state, updated_at = excluded.updated_at;

  if p_metrics is not null then
    insert into public.metrics(device_id, owner_id, cpu, ram, swap, gpu, cpu_temp, gpu_temp,
                               net_rx, net_tx, battery, plugged, disk_used_pct)
    values (d.id, d.owner_id,
      (p_metrics->>'cpu')::real, (p_metrics->>'ram')::real, (p_metrics->>'swap')::real,
      (p_metrics->>'gpu')::real, (p_metrics->>'cpu_temp')::real, (p_metrics->>'gpu_temp')::real,
      (p_metrics->>'net_rx')::real, (p_metrics->>'net_tx')::real,
      (p_metrics->>'battery')::real, (p_metrics->>'plugged')::boolean,
      (p_metrics->>'disk_used_pct')::real);
  end if;

  return jsonb_build_object('device_id', d.id, 'name', d.name);
end $$;

-- Agent: set its ntfy topic (so the cloud can send "laptop went offline")
create or replace function public.agent_set_topic(p_token text, p_topic text)
returns void
language plpgsql security definer set search_path = ''
as $$
declare d public.devices;
begin
  d := private.device_for_token(p_token);
  if d.id is null then raise exception 'invalid device token' using errcode = '28000'; end if;
  update public.devices set ntfy_topic = nullif(left(p_topic, 128), '') where id = d.id;
end $$;

-- Agent: storage snapshot for growth trends
create or replace function public.agent_push_disk(p_token text, p_drives jsonb, p_folders jsonb)
returns void
language plpgsql security definer set search_path = ''
as $$
declare d public.devices;
begin
  d := private.device_for_token(p_token);
  if d.id is null then raise exception 'invalid device token' using errcode = '28000'; end if;
  insert into public.disk_snapshots(device_id, owner_id, drives, folders)
  values (d.id, d.owner_id, p_drives, p_folders);
end $$;

-- Agent: power timeline events [{ts, kind, detail}]
create or replace function public.agent_push_events(p_token text, p_events jsonb)
returns void
language plpgsql security definer set search_path = ''
as $$
declare d public.devices;
begin
  d := private.device_for_token(p_token);
  if d.id is null then raise exception 'invalid device token' using errcode = '28000'; end if;
  insert into public.power_events(device_id, owner_id, ts, kind, detail)
  select d.id, d.owner_id, (e->>'ts')::timestamptz, e->>'kind', e->>'detail'
  from jsonb_array_elements(p_events) e
  on conflict do nothing;
end $$;

-- Agent: log an alert it sent
create or replace function public.agent_alert(p_token text, p_kind text, p_message text)
returns void
language plpgsql security definer set search_path = ''
as $$
declare d public.devices;
begin
  d := private.device_for_token(p_token);
  if d.id is null then raise exception 'invalid device token' using errcode = '28000'; end if;
  insert into public.alerts(device_id, owner_id, kind, message)
  values (d.id, d.owner_id, left(p_kind, 40), left(p_message, 500));
end $$;

-- Agent: claim pending commands. The PIN is stripped from stored args once claimed.
create or replace function public.agent_take_commands(p_token text)
returns table (id uuid, action text, args jsonb)
language plpgsql security definer set search_path = ''
as $$
declare d public.devices;
begin
  d := private.device_for_token(p_token);
  if d.id is null then raise exception 'invalid device token' using errcode = '28000'; end if;

  update public.commands c set status = 'expired'
  where c.device_id = d.id and c.status = 'pending' and c.expires_at <= now();

  return query
  with picked as (
    select c.id, c.action, c.args from public.commands c
    where c.device_id = d.id and c.status = 'pending' and c.expires_at > now()
    order by c.created_at
    for update skip locked
  ), upd as (
    update public.commands c
    set status = 'taken', taken_at = now(), args = c.args - 'pin'
    from picked p where c.id = p.id
    returning c.id
  )
  select p.id, p.action, p.args from picked p join upd u on u.id = p.id;
end $$;

-- Agent: report the outcome of a command
create or replace function public.agent_finish_command(p_token text, p_id uuid, p_ok boolean, p_result text)
returns void
language plpgsql security definer set search_path = ''
as $$
declare d public.devices;
begin
  d := private.device_for_token(p_token);
  if d.id is null then raise exception 'invalid device token' using errcode = '28000'; end if;
  update public.commands
  set status = case when p_ok then 'done' else 'failed' end,
      result = left(p_result, 1000), done_at = now()
  where id = p_id and device_id = d.id;
end $$;

revoke execute on all functions in schema public from public;
revoke execute on function private.device_for_token(text) from public;
grant execute on function public.create_device(text) to authenticated;
grant execute on function public.agent_push(text, jsonb, jsonb) to anon, authenticated;
grant execute on function public.agent_set_topic(text, text) to anon, authenticated;
grant execute on function public.agent_push_disk(text, jsonb, jsonb) to anon, authenticated;
grant execute on function public.agent_push_events(text, jsonb) to anon, authenticated;
grant execute on function public.agent_alert(text, text, text) to anon, authenticated;
grant execute on function public.agent_take_commands(text) to anon, authenticated;
grant execute on function public.agent_finish_command(text, uuid, boolean, text) to anon, authenticated;

-- ===== hemo_cron_jobs
create extension if not exists pg_cron;
create extension if not exists pg_net;

-- Roll raw metrics into hourly averages, then prune old data
create or replace function private.rollup_and_prune()
returns void
language plpgsql security definer set search_path = ''
as $$
begin
  insert into public.metrics_hourly(device_id, owner_id, hour, cpu_avg, cpu_max, ram_avg, ram_max,
                                    gpu_avg, net_rx_avg, net_tx_avg, battery_avg, samples)
  select device_id, owner_id, date_trunc('hour', ts),
         avg(cpu), max(cpu), avg(ram), max(ram), avg(gpu),
         avg(net_rx), avg(net_tx), avg(battery), count(*)
  from public.metrics
  where ts >= date_trunc('hour', now()) - interval '48 hours'
    and ts <  date_trunc('hour', now())
  group by device_id, owner_id, date_trunc('hour', ts)
  on conflict (device_id, hour) do update set
    cpu_avg = excluded.cpu_avg, cpu_max = excluded.cpu_max,
    ram_avg = excluded.ram_avg, ram_max = excluded.ram_max,
    gpu_avg = excluded.gpu_avg, net_rx_avg = excluded.net_rx_avg,
    net_tx_avg = excluded.net_tx_avg, battery_avg = excluded.battery_avg,
    samples = excluded.samples;

  delete from public.metrics        where ts   < now() - interval '7 days';
  delete from public.metrics_hourly where hour < now() - interval '400 days';
  delete from public.disk_snapshots where ts   < now() - interval '365 days';
  delete from public.power_events   where ts   < now() - interval '365 days';
  delete from public.commands       where created_at < now() - interval '7 days';
  delete from public.alerts         where ts   < now() - interval '90 days';
end $$;

-- Phone alert via ntfy when a device stops checking in for 3 minutes
create or replace function private.check_offline()
returns void
language plpgsql security definer set search_path = ''
as $$
declare r record;
begin
  for r in
    select d.id, d.owner_id, d.name, d.ntfy_topic, d.last_seen, s.state
    from public.devices d
    left join public.device_state s on s.device_id = d.id
    where d.last_seen < now() - interval '3 minutes'
      and not d.offline_alerted
  loop
    update public.devices set offline_alerted = true where id = r.id;
    insert into public.alerts(device_id, owner_id, kind, message)
    values (r.id, r.owner_id, 'offline',
            r.name || ' went offline (last battery ' || coalesce(r.state->'battery'->>'percent', '?') || '%)');
    if r.ntfy_topic is not null then
      perform net.http_post(
        url := 'https://ntfy.sh/',
        body := jsonb_build_object(
          'topic', r.ntfy_topic,
          'title', r.name || ' went offline',
          'message', 'No check-in since ' || to_char(r.last_seen at time zone 'Asia/Kolkata', 'HH24:MI') ||
                     ' IST. Last battery: ' || coalesce(r.state->'battery'->>'percent', '?') || '%',
          'tags', jsonb_build_array('electric_plug'),
          'priority', 3)
      );
    end if;
  end loop;
end $$;

revoke execute on function private.rollup_and_prune() from public;
revoke execute on function private.check_offline() from public;

select cron.schedule('hemo-rollup-prune', '5 * * * *', 'select private.rollup_and_prune()');
select cron.schedule('hemo-offline-check', '* * * * *', 'select private.check_offline()');

-- ===== hemo_tighten_grants
revoke execute on function public.create_device(text) from anon;
revoke execute on function public.agent_push(text, jsonb, jsonb) from authenticated;
revoke execute on function public.agent_set_topic(text, text) from authenticated;
revoke execute on function public.agent_push_disk(text, jsonb, jsonb) from authenticated;
revoke execute on function public.agent_push_events(text, jsonb) from authenticated;
revoke execute on function public.agent_alert(text, text, text) from authenticated;
revoke execute on function public.agent_take_commands(text) from authenticated;
revoke execute on function public.agent_finish_command(text, uuid, boolean, text) from authenticated;

drop extension if exists pg_net;
create extension pg_net with schema extensions;

-- Default privileges: stop new public functions being auto-granted to anon
alter default privileges in schema public revoke execute on functions from anon;

-- ===== hemo_metrics_series
create or replace function public.metrics_series(p_device uuid, p_hours int)
returns table (t timestamptz, cpu real, cpu_max real, ram real, gpu real, net_rx real, net_tx real,
               battery real, cpu_temp real)
language plpgsql stable security invoker set search_path = ''
as $$
declare
  v_bucket interval := case
    when p_hours <= 6 then interval '2 minutes'
    when p_hours <= 24 then interval '10 minutes'
    when p_hours <= 168 then interval '1 hour'
    else interval '1 day' end;
begin
  if p_hours <= 168 then
    return query
      select date_bin(v_bucket, m.ts, timestamptz '2000-01-01') as t,
             avg(m.cpu)::real, max(m.cpu)::real, avg(m.ram)::real, avg(m.gpu)::real,
             avg(m.net_rx)::real, avg(m.net_tx)::real, avg(m.battery)::real, avg(m.cpu_temp)::real
      from public.metrics m
      where m.device_id = p_device and m.ts > now() - make_interval(hours => p_hours)
      group by 1 order by 1;
  else
    return query
      select date_bin(v_bucket, h.hour, timestamptz '2000-01-01') as t,
             avg(h.cpu_avg)::real, max(h.cpu_max)::real, avg(h.ram_avg)::real, avg(h.gpu_avg)::real,
             avg(h.net_rx_avg)::real, avg(h.net_tx_avg)::real, avg(h.battery_avg)::real, null::real
      from public.metrics_hourly h
      where h.device_id = p_device and h.hour > now() - make_interval(hours => p_hours)
      group by 1 order by 1;
  end if;
end $$;

revoke execute on function public.metrics_series(uuid, int) from public, anon;
grant execute on function public.metrics_series(uuid, int) to authenticated;

-- ===== hemo_push_notifications
create table public.push_subscriptions (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  endpoint text not null unique,
  p256dh text not null,
  auth text not null,
  user_agent text,
  created_at timestamptz not null default now(),
  last_ok timestamptz,
  fail_count int not null default 0
);
create index push_subscriptions_owner_idx on public.push_subscriptions(owner_id);
alter table public.push_subscriptions enable row level security;
create policy "owner reads subs" on public.push_subscriptions for select to authenticated using ((select auth.uid()) = owner_id);
create policy "owner adds subs" on public.push_subscriptions for insert to authenticated with check ((select auth.uid()) = owner_id);
create policy "owner updates subs" on public.push_subscriptions for update to authenticated using ((select auth.uid()) = owner_id) with check ((select auth.uid()) = owner_id);
create policy "owner removes subs" on public.push_subscriptions for delete to authenticated using ((select auth.uid()) = owner_id);

-- Keys live in Supabase Vault; only the Edge Function (service role) can read them.
create or replace function public.push_config()
returns jsonb
language sql stable security definer set search_path = ''
as $$
  select jsonb_build_object(
    'public',  (select decrypted_secret from vault.decrypted_secrets where name = 'hemo_vapid_public'),
    'private', (select decrypted_secret from vault.decrypted_secrets where name = 'hemo_vapid_private'),
    'secret',  (select decrypted_secret from vault.decrypted_secrets where name = 'hemo_push_secret'))
$$;
revoke execute on function public.push_config() from public, anon, authenticated;
grant execute on function public.push_config() to service_role;

-- Every alert row (agent alerts, offline check, test) fans out to your phones.
create or replace function private.notify_push()
returns trigger
language plpgsql security definer set search_path = ''
as $$
declare v_secret text;
begin
  select decrypted_secret into v_secret from vault.decrypted_secrets where name = 'hemo_push_secret';
  if v_secret is null then return new; end if;
  if not exists (select 1 from public.push_subscriptions where owner_id = new.owner_id) then return new; end if;
  perform net.http_post(
    url := 'https://YOUR_PROJECT_REF.supabase.co/functions/v1/send-push',
    body := jsonb_build_object('alert_id', new.id),
    headers := jsonb_build_object('Content-Type', 'application/json', 'x-hemo-secret', v_secret)
  );
  return new;
end $$;
revoke execute on function private.notify_push() from public;

create trigger alerts_push after insert on public.alerts
for each row execute function private.notify_push();

-- ===== hemo_push_revoke_anon
revoke all on public.push_subscriptions from anon;
revoke truncate, references, trigger on public.push_subscriptions from authenticated;

-- ===== hemo_v12
-- ---------------------------------------------------------------- "Got it" acknowledgements
create table public.issue_acks (
  device_id uuid not null references public.devices(id) on delete cascade,
  owner_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  issue_key text not null check (length(issue_key) <= 60),
  mode text not null check (mode in ('worse', 'until', 'forever')),
  baseline jsonb not null default '{}'::jsonb,
  until timestamptz,
  label text check (length(label) <= 200),
  created_at timestamptz not null default now(),
  primary key (device_id, issue_key)
);
create index issue_acks_owner_idx on public.issue_acks(owner_id);
alter table public.issue_acks enable row level security;
create policy "owner reads acks" on public.issue_acks for select to authenticated using ((select auth.uid()) = owner_id);
create policy "owner adds acks" on public.issue_acks for insert to authenticated
  with check ((select auth.uid()) = owner_id and exists (select 1 from public.devices d where d.id = device_id and d.owner_id = (select auth.uid())));
create policy "owner updates acks" on public.issue_acks for update to authenticated
  using ((select auth.uid()) = owner_id) with check ((select auth.uid()) = owner_id);
create policy "owner removes acks" on public.issue_acks for delete to authenticated using ((select auth.uid()) = owner_id);
revoke all on public.issue_acks from anon;
revoke truncate, references, trigger on public.issue_acks from authenticated;

create or replace function public.agent_get_acks(p_token text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare d public.devices;
begin
  d := private.device_for_token(p_token);
  if d.id is null then raise exception 'invalid device token' using errcode = '28000'; end if;
  return coalesce((select jsonb_agg(jsonb_build_object('key', issue_key, 'mode', mode, 'baseline', baseline, 'until', until))
                   from public.issue_acks where device_id = d.id), '[]'::jsonb);
end $$;
revoke execute on function public.agent_get_acks(text) from public, authenticated;
grant execute on function public.agent_get_acks(text) to anon;

-- ---------------------------------------------------------------- per-app history
alter table public.metrics add column apps jsonb;
alter table public.metrics_hourly add column apps jsonb;

create or replace function public.agent_push(p_token text, p_state jsonb, p_metrics jsonb default null)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare d public.devices;
begin
  d := private.device_for_token(p_token);
  if d.id is null then raise exception 'invalid device token' using errcode = '28000'; end if;
  update public.devices set last_seen = now(), offline_alerted = false where id = d.id;
  insert into public.device_state(device_id, owner_id, updated_at, state)
  values (d.id, d.owner_id, now(), p_state)
  on conflict (device_id) do update set state = excluded.state, updated_at = excluded.updated_at;
  if p_metrics is not null then
    insert into public.metrics(device_id, owner_id, cpu, ram, swap, gpu, cpu_temp, gpu_temp,
                               net_rx, net_tx, battery, plugged, disk_used_pct, apps)
    values (d.id, d.owner_id,
      (p_metrics->>'cpu')::real, (p_metrics->>'ram')::real, (p_metrics->>'swap')::real,
      (p_metrics->>'gpu')::real, (p_metrics->>'cpu_temp')::real, (p_metrics->>'gpu_temp')::real,
      (p_metrics->>'net_rx')::real, (p_metrics->>'net_tx')::real,
      (p_metrics->>'battery')::real, (p_metrics->>'plugged')::boolean,
      (p_metrics->>'disk_used_pct')::real,
      case when jsonb_typeof(p_metrics->'apps') = 'array' then p_metrics->'apps' end);
  end if;
  return jsonb_build_object('device_id', d.id, 'name', d.name);
end $$;

create or replace function private.rollup_and_prune()
returns void language plpgsql security definer set search_path = '' as $$
begin
  insert into public.metrics_hourly(device_id, owner_id, hour, cpu_avg, cpu_max, ram_avg, ram_max,
                                    gpu_avg, net_rx_avg, net_tx_avg, battery_avg, samples)
  select device_id, owner_id, date_trunc('hour', ts),
         avg(cpu), max(cpu), avg(ram), max(ram), avg(gpu),
         avg(net_rx), avg(net_tx), avg(battery), count(*)
  from public.metrics
  where ts >= date_trunc('hour', now()) - interval '48 hours'
    and ts <  date_trunc('hour', now())
  group by device_id, owner_id, date_trunc('hour', ts)
  on conflict (device_id, hour) do update set
    cpu_avg = excluded.cpu_avg, cpu_max = excluded.cpu_max,
    ram_avg = excluded.ram_avg, ram_max = excluded.ram_max,
    gpu_avg = excluded.gpu_avg, net_rx_avg = excluded.net_rx_avg,
    net_tx_avg = excluded.net_tx_avg, battery_avg = excluded.battery_avg,
    samples = excluded.samples;

  -- top apps per hour: average memory/CPU while running, peak memory, how many samples it was seen in
  with x as (
    select m.device_id, date_trunc('hour', m.ts) as h, a->>'name' as n,
           (a->>'mem')::float8 as mem, (a->>'cpu')::float8 as cpu
    from public.metrics m, jsonb_array_elements(m.apps) a
    where m.apps is not null
      and m.ts >= date_trunc('hour', now()) - interval '48 hours'
      and m.ts <  date_trunc('hour', now())
  ), agg as (
    select device_id, h, n, avg(mem) mem_avg, max(mem) mem_max, avg(cpu) cpu_avg, max(cpu) cpu_max, count(*) seen,
           row_number() over (partition by device_id, h order by avg(mem) desc) rn_mem,
           row_number() over (partition by device_id, h order by avg(cpu) desc) rn_cpu
    from x group by device_id, h, n
  ), top as (
    select device_id, h, jsonb_agg(jsonb_build_object('name', n, 'mem_avg', round(mem_avg), 'mem_max', round(mem_max),
             'cpu_avg', round(cpu_avg::numeric, 1), 'cpu_max', round(cpu_max::numeric, 1), 'seen', seen)) apps
    from agg where rn_mem <= 12 or rn_cpu <= 6 group by device_id, h
  )
  update public.metrics_hourly mh set apps = top.apps
  from top where mh.device_id = top.device_id and mh.hour = top.h;

  delete from public.metrics        where ts   < now() - interval '7 days';
  delete from public.metrics_hourly where hour < now() - interval '400 days';
  delete from public.disk_snapshots where ts   < now() - interval '365 days';
  delete from public.power_events   where ts   < now() - interval '365 days';
  delete from public.commands       where created_at < now() - interval '7 days';
  delete from public.alerts         where ts   < now() - interval '90 days';
  delete from public.issue_acks     where mode = 'until' and until < now() - interval '1 day';
end $$;

-- Biggest apps over a range. Raw samples for up to 7 days, hourly rollups beyond.
create or replace function public.app_history(p_device uuid, p_hours integer)
returns table(name text, mem_avg real, mem_max real, cpu_avg real, cpu_max real, seen_pct real)
language plpgsql stable set search_path = '' as $$
begin
  if p_hours <= 168 then
    return query
      with s as (select m.ts, m.apps from public.metrics m
                 where m.device_id = p_device and m.apps is not null and m.ts > now() - make_interval(hours => p_hours)),
           tot as (select count(*)::real c from s)
      select a->>'name', avg((a->>'mem')::float8)::real, max((a->>'mem')::float8)::real,
             avg((a->>'cpu')::float8)::real, max((a->>'cpu')::float8)::real,
             (100.0 * count(*) / greatest((select c from tot), 1))::real
      from s, jsonb_array_elements(s.apps) a group by 1 order by 2 desc limit 25;
  else
    return query
      with s as (select h.hour, h.apps, h.samples from public.metrics_hourly h
                 where h.device_id = p_device and h.apps is not null and h.hour > now() - make_interval(hours => p_hours)),
           tot as (select count(*)::real c from s)
      select a->>'name', avg((a->>'mem_avg')::float8)::real, max((a->>'mem_max')::float8)::real,
             avg((a->>'cpu_avg')::float8)::real, max((a->>'cpu_max')::float8)::real,
             (100.0 * count(*) / greatest((select c from tot), 1))::real
      from s, jsonb_array_elements(s.apps) a group by 1 order by 2 desc limit 25;
  end if;
end $$;

create or replace function public.app_series(p_device uuid, p_hours integer, p_name text)
returns table(t timestamptz, mem real, cpu real)
language plpgsql stable set search_path = '' as $$
declare
  v_bucket interval := case when p_hours <= 6 then interval '2 minutes' when p_hours <= 24 then interval '10 minutes'
                            when p_hours <= 168 then interval '1 hour' else interval '1 day' end;
begin
  if p_hours <= 168 then
    return query
      select date_bin(v_bucket, m.ts, timestamptz '2000-01-01'),
             coalesce(avg((a->>'mem')::float8), 0)::real, coalesce(avg((a->>'cpu')::float8), 0)::real
      from public.metrics m
      left join lateral (select x from jsonb_array_elements(m.apps) x where x->>'name' = p_name limit 1) j(a) on true
      where m.device_id = p_device and m.apps is not null and m.ts > now() - make_interval(hours => p_hours)
      group by 1 order by 1;
  else
    return query
      select date_bin(v_bucket, h.hour, timestamptz '2000-01-01'),
             coalesce(avg((a->>'mem_avg')::float8), 0)::real, coalesce(avg((a->>'cpu_avg')::float8), 0)::real
      from public.metrics_hourly h
      left join lateral (select x from jsonb_array_elements(h.apps) x where x->>'name' = p_name limit 1) j(a) on true
      where h.device_id = p_device and h.apps is not null and h.hour > now() - make_interval(hours => p_hours)
      group by 1 order by 1;
  end if;
end $$;
revoke execute on function public.app_history(uuid, integer) from public, anon;
revoke execute on function public.app_series(uuid, integer, text) from public, anon;
grant execute on function public.app_history(uuid, integer) to authenticated;
grant execute on function public.app_series(uuid, integer, text) to authenticated;

-- ---------------------------------------------------------------- battery health
create table public.battery_health (
  device_id uuid not null references public.devices(id) on delete cascade,
  owner_id uuid not null references auth.users(id) on delete cascade,
  day date not null,
  design_mwh integer,
  full_mwh integer,
  cycles integer,
  primary key (device_id, day)
);
create index battery_health_owner_idx on public.battery_health(owner_id);
alter table public.battery_health enable row level security;
create policy "owner reads battery" on public.battery_health for select to authenticated using ((select auth.uid()) = owner_id);
revoke all on public.battery_health from anon;
revoke insert, update, delete, truncate, references, trigger on public.battery_health from authenticated;

create or replace function public.agent_push_battery(p_token text, p_rows jsonb)
returns void language plpgsql security definer set search_path = '' as $$
declare d public.devices;
begin
  d := private.device_for_token(p_token);
  if d.id is null then raise exception 'invalid device token' using errcode = '28000'; end if;
  insert into public.battery_health(device_id, owner_id, day, design_mwh, full_mwh, cycles)
  select d.id, d.owner_id, (r->>'day')::date, (r->>'design')::int, (r->>'full')::int, (r->>'cycles')::int
  from jsonb_array_elements(p_rows) r
  where (r->>'day') is not null
  limit 1000
  on conflict (device_id, day) do update set design_mwh = excluded.design_mwh, full_mwh = excluded.full_mwh,
    cycles = coalesce(excluded.cycles, public.battery_health.cycles);
end $$;
revoke execute on function public.agent_push_battery(text, jsonb) from public, authenticated;
grant execute on function public.agent_push_battery(text, jsonb) to anon;

-- ---------------------------------------------------------------- daily summary
alter table public.devices add column summary_enabled boolean not null default true,
                           add column summary_hour smallint not null default 21 check (summary_hour between 0 and 23);

create or replace function private.daily_summary(p_force_device uuid default null)
returns void language plpgsql security definer set search_path = '' as $$
declare
  r record; s record; v_msg text; v_crashes int; v_disk_now real; v_disk_then real;
  v_hour int := extract(hour from now() at time zone 'Asia/Kolkata');
begin
  for r in select * from public.devices d
           where (p_force_device is null and d.summary_enabled and d.summary_hour = v_hour) or d.id = p_force_device
  loop
    select count(distinct date_trunc('minute', ts)) as mins,
           count(distinct date_trunc('minute', ts)) filter (where plugged = false) as bat_mins,
           avg(cpu) cpu_avg, max(cpu) cpu_max, avg(ram) ram_avg, max(ram) ram_max
      into s from public.metrics where device_id = r.id and ts > now() - interval '24 hours';
    if coalesce(s.mins, 0) = 0 then continue; end if;
    select count(*) into v_crashes from public.power_events
      where device_id = r.id and kind = 'crash' and ts > now() - interval '24 hours';
    select disk_used_pct into v_disk_now from public.metrics where device_id = r.id and disk_used_pct is not null order by ts desc limit 1;
    select disk_used_pct into v_disk_then from public.metrics where device_id = r.id and disk_used_pct is not null and ts > now() - interval '24 hours' order by ts limit 1;

    v_msg := 'On ' || (s.mins / 60) || ' h ' || (s.mins % 60) || ' m'
      || case when s.bat_mins > 0 then ' (' || (s.bat_mins / 60) || ' h ' || (s.bat_mins % 60) || ' m on battery)' else '' end
      || '. CPU avg ' || round(s.cpu_avg) || '%, peak ' || round(s.cpu_max) || '%'
      || '. RAM avg ' || round(s.ram_avg) || '%, peak ' || round(s.ram_max) || '%'
      || coalesce('. C: ' || round(v_disk_now) || '% full'
                  || case when v_disk_then is not null and abs(v_disk_now - v_disk_then) >= 0.1
                          then ' (' || case when v_disk_now >= v_disk_then then '+' else '' end || round((v_disk_now - v_disk_then)::numeric, 1) || ')' else '' end, '')
      || case when v_crashes > 0 then '. ' || v_crashes || ' unexpected shutdown' || case when v_crashes > 1 then 's' else '' end else '. No crashes' end
      || '.';

    insert into public.alerts(device_id, owner_id, kind, message) values (r.id, r.owner_id, 'summary', 'Today: ' || v_msg);
    if r.ntfy_topic is not null then
      perform net.http_post(url := 'https://ntfy.sh/',
        body := jsonb_build_object('topic', r.ntfy_topic, 'title', r.name || ': today', 'message', v_msg, 'tags', jsonb_build_array('bar_chart'), 'priority', 2));
    end if;
  end loop;
end $$;
revoke execute on function private.daily_summary(uuid) from public;

select cron.schedule('hemo-daily-summary', '0 * * * *', $$select private.daily_summary()$$);

-- ===== hemo_v12_summary_wording
create or replace function private.daily_summary(p_force_device uuid default null)
returns void language plpgsql security definer set search_path = '' as $$
declare
  r record; s record; v_msg text; v_crashes int; v_disk_now real; v_disk_then real; v_delta numeric;
  v_hour int := extract(hour from now() at time zone 'Asia/Kolkata');
begin
  for r in select * from public.devices d
           where (p_force_device is null and d.summary_enabled and d.summary_hour = v_hour) or d.id = p_force_device
  loop
    select count(distinct date_trunc('minute', ts)) as mins,
           count(distinct date_trunc('minute', ts)) filter (where plugged = false) as bat_mins,
           avg(cpu) cpu_avg, max(cpu) cpu_max, avg(ram) ram_avg, max(ram) ram_max
      into s from public.metrics where device_id = r.id and ts > now() - interval '24 hours';
    if coalesce(s.mins, 0) = 0 then continue; end if;
    select count(*) into v_crashes from public.power_events
      where device_id = r.id and kind = 'crash' and ts > now() - interval '24 hours';
    select disk_used_pct into v_disk_now from public.metrics where device_id = r.id and disk_used_pct is not null order by ts desc limit 1;
    select disk_used_pct into v_disk_then from public.metrics where device_id = r.id and disk_used_pct is not null and ts > now() - interval '24 hours' order by ts limit 1;
    v_delta := round((v_disk_now - v_disk_then)::numeric, 1);

    v_msg := 'On ' || (s.mins / 60) || ' h ' || (s.mins % 60) || ' m'
      || case when s.bat_mins > 0 then ' (' || (s.bat_mins / 60) || ' h ' || (s.bat_mins % 60) || ' m on battery)' else '' end
      || '. CPU avg ' || round(s.cpu_avg) || '%, peak ' || round(s.cpu_max) || '%'
      || '. RAM avg ' || round(s.ram_avg) || '%, peak ' || round(s.ram_max) || '%'
      || coalesce('. C: ' || round(v_disk_now) || '% full'
                  || case when v_delta >= 0.1 then ', up ' || v_delta || '% today'
                          when v_delta <= -0.1 then ', ' || abs(v_delta) || '% freed today' else '' end, '')
      || case when v_crashes > 0 then '. ' || v_crashes || ' unexpected shutdown' || case when v_crashes > 1 then 's' else '' end else '. No crashes' end
      || '.';

    insert into public.alerts(device_id, owner_id, kind, message) values (r.id, r.owner_id, 'summary', 'Today: ' || v_msg);
    if r.ntfy_topic is not null then
      perform net.http_post(url := 'https://ntfy.sh/',
        body := jsonb_build_object('topic', r.ntfy_topic, 'title', r.name || ': today', 'message', v_msg, 'tags', jsonb_build_array('bar_chart'), 'priority', 2));
    end if;
  end loop;
end $$;
revoke execute on function private.daily_summary(uuid) from public;

-- ===== app_icons
create table public.app_icons (
  device_id uuid not null references public.devices(id) on delete cascade,
  owner_id uuid not null references auth.users(id) on delete cascade,
  name text not null check (char_length(name) <= 128),
  icon text not null check (char_length(icon) <= 40000 and icon like 'data:image/png;base64,%'),
  updated_at timestamptz not null default now(),
  primary key (device_id, name)
);
create index app_icons_owner_idx on public.app_icons (owner_id);
alter table public.app_icons enable row level security;
revoke all on public.app_icons from anon, authenticated;
grant select on public.app_icons to authenticated;
create policy "owner reads app icons" on public.app_icons for select to authenticated
  using ((select auth.uid()) = owner_id);

-- same pattern as the other agent_* functions: the device token is the credential
create function public.agent_push_icons(p_token text, p_rows jsonb)
returns void language plpgsql security definer set search_path to '' as $$
declare d public.devices;
begin
  d := private.device_for_token(p_token);
  if d.id is null then raise exception 'invalid device token' using errcode = '28000'; end if;
  insert into public.app_icons(device_id, owner_id, name, icon)
  select distinct on (r->>'name') d.id, d.owner_id, r->>'name', r->>'icon'
  from jsonb_array_elements(p_rows) with ordinality t(r, n)
  where n <= 100 and r->>'name' is not null and r->>'icon' is not null
    and (select count(*) from public.app_icons where device_id = d.id) < 1000
  on conflict (device_id, name) do update set icon = excluded.icon, updated_at = now();
end $$;
revoke all on function public.agent_push_icons(text, jsonb) from public;
grant execute on function public.agent_push_icons(text, jsonb) to anon;

-- ===== app_icons_function_agent_only
revoke execute on function public.agent_push_icons(text, jsonb) from authenticated;

