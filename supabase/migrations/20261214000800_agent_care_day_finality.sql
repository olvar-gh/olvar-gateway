drop trigger readings_invalidate_late_care_days on public.readings;
drop trigger devices_rebuild_care_days_on_calibration_change on public.devices;
drop trigger devices_reopen_care_days_on_link on public.devices;
drop trigger devices_reopen_care_days_on_relink on public.devices;
drop trigger plants_rebuild_care_days_on_timezone_change on public.plants;
drop trigger plants_reopen_care_days_on_threshold_change on public.plants;
drop trigger plant_profiles_reopen_care_days_on_preset_change on public.plant_profiles;

drop function agent_cron.invalidate_late_care_days();
drop function agent_cron.rebuild_care_days_on_calibration_change();
drop function agent_cron.reopen_care_days_on_device_link();
drop function agent_cron.rebuild_care_days_on_timezone_change();
drop function agent_cron.reopen_care_days_on_threshold_change();
drop function agent_cron.reopen_care_days_on_preset_change();
drop function agent_cron.reopen_recomputable_care_days(uuid);
drop function agent_private.care_days_recomputable_from(uuid);
drop table agent_private.device_links;

create function agent_cron.guard_care_day() returns trigger
  language plpgsql security invoker set search_path = '' as $$
begin
  if tg_op <> 'INSERT' then
    raise exception 'care_day_is_final' using errcode = '55000';
  end if;
  if exists (select 1 from agent_private.care_day_records where plant_id = new.plant_id and day = new.day) then
    return null;
  end if;
  return new;
end $$;

create trigger care_day_finality before insert or update or delete on agent_private.care_day_records
  for each row execute function agent_cron.guard_care_day();
create trigger care_day_no_truncate before truncate on agent_private.care_day_records
  for each statement execute function agent_cron.guard_care_day();

create or replace function agent_private.care_days(p_plant_id uuid, created timestamptz, tz text, p_now timestamptz)
  returns table (day date, observed boolean, needs_care boolean, streak_ok boolean)
  language sql stable security invoker set search_path = '' as $$
  with archived as materialized (
    select day, observed, needs_care, streak_ok from agent_private.care_day_records
    where plant_id = p_plant_id and day <= (p_now at time zone tz)::date
  ), bounds as (
    select (p_now at time zone tz)::date as today, (created at time zone tz)::date as first_day,
           greatest((created at time zone tz)::date, max(day) + 1) as live_from
    from archived
  ), points as (
    select h.started_at, h.ended_at, h.mood in ('thirsty','too_cold','too_warm','needs_light') as needs
    from bounds b cross join lateral agent_private.history(p_plant_id,
      greatest(b.first_day, b.live_from - 1)::timestamp at time zone tz, p_now, true) h
    where b.live_from <= b.today
  ), changes as (
    select *, lag(ended_at) over w as prev_end, lag(needs) over w as prev_needs
    from points window w as (order by started_at)
  ), runs as (
    select *, count(*) filter (where prev_end < started_at or prev_needs is distinct from needs)
              over (order by started_at) as episode
    from changes
  ), spans as (
    select min(started_at) as first_at, max(ended_at) as last_at, needs
    from runs group by episode, needs
  ), dates as (
    select b.today - n as day, b.live_from
    from bounds b cross join lateral generate_series(0, greatest(6, b.today - b.live_from)) g(n)
  ), days as (
    select day, day::timestamp at time zone tz as lo, (day+1)::timestamp at time zone tz as hi from dates
    where day >= live_from
  )
  select * from archived
  union all
  select day, false, false, true from dates
   where day < live_from and not exists (select 1 from archived a where a.day = dates.day)
  union all
  select d.day, count(s.first_at) > 0,
         coalesce(sum(least(s.last_at,d.hi) - greatest(s.first_at,d.lo)) filter (where s.needs)
                  >= interval '1 hour', false),
         not coalesce(bool_or(s.needs and s.first_at + interval '12 hours' <= s.last_at
                              and s.first_at + interval '12 hours' < d.hi), false)
  from days d left join spans s on s.first_at < d.hi and (s.last_at > d.lo or s.first_at = d.lo)
  group by d.day
$$;

create function agent_cron.seal_care_days(p_plant_id uuid) returns void
  language plpgsql security definer set search_path = '' as $$
declare
  plant public.plants;
  today date;
  last_day date;
begin
  perform pg_catalog.pg_advisory_xact_lock(727001);
  select * into plant from public.plants where id = p_plant_id;
  if not found then return; end if;
  today := (now() at time zone plant.timezone)::date;
  select max(day) into last_day from agent_private.care_day_records where plant_id = p_plant_id;
  if greatest((plant.created_at at time zone plant.timezone)::date, last_day + 1) >= today then
    return;
  end if;
  insert into agent_private.care_day_records (plant_id, day, observed, needs_care, streak_ok)
  select plant.id, c.day, c.observed, c.needs_care, c.streak_ok
    from agent_private.care_days(plant.id, plant.created_at, plant.timezone, now()) c
   where c.day >= greatest((plant.created_at at time zone plant.timezone)::date, last_day + 1)
     and c.day < today
  on conflict do nothing;
end $$;

create function agent_cron.lock_care_inputs() returns trigger
  language plpgsql security invoker set search_path = '' as $$
begin
  perform pg_catalog.pg_advisory_xact_lock(727001);
  return null;
end $$;

create trigger devices_lock_care_inputs before delete or update of plant_id, soil_dry_raw, soil_wet_raw on public.devices
  for each statement execute function agent_cron.lock_care_inputs();
create trigger plants_lock_care_inputs before update of timezone, threshold_overrides, profile_id on public.plants
  for each statement execute function agent_cron.lock_care_inputs();
create trigger plant_profiles_lock_care_inputs before update of thresholds on public.plant_profiles
  for each statement execute function agent_cron.lock_care_inputs();

create function agent_cron.seal_before_input_change() returns trigger
  language plpgsql security definer set search_path = '' as $$
begin
  if tg_table_name = 'plants' then
    perform agent_cron.seal_care_days(old.id);
  elsif tg_table_name = 'plant_profiles' then
    perform agent_cron.seal_care_days(p.id) from public.plants p where p.profile_id = old.id;
  else
    if tg_op <> 'INSERT' and old.plant_id is not null then
      perform agent_cron.seal_care_days(old.plant_id);
    end if;
    if tg_op = 'DELETE' then return old; end if;
    if new.plant_id is not null and new.plant_id is distinct from old.plant_id
       and (tg_op <> 'INSERT' or exists (
         select 1 from agent_private.care_day_records where plant_id = new.plant_id
       )) then
      perform agent_cron.seal_care_days(new.plant_id);
    end if;
  end if;
  return new;
end $$;

create trigger plants_seal_care_days before update of timezone, threshold_overrides, profile_id on public.plants
  for each row when (old.timezone is distinct from new.timezone
                     or old.threshold_overrides is distinct from new.threshold_overrides
                     or old.profile_id is distinct from new.profile_id)
  execute function agent_cron.seal_before_input_change();
create trigger plant_profiles_seal_care_days before update of thresholds on public.plant_profiles
  for each row when (old.thresholds is distinct from new.thresholds)
  execute function agent_cron.seal_before_input_change();
create trigger devices_seal_care_days before update of plant_id, soil_dry_raw, soil_wet_raw on public.devices
  for each row when (old.plant_id is distinct from new.plant_id
                     or old.soil_dry_raw is distinct from new.soil_dry_raw
                     or old.soil_wet_raw is distinct from new.soil_wet_raw)
  execute function agent_cron.seal_before_input_change();
create trigger devices_seal_before_link before insert on public.devices
  for each row when (new.plant_id is not null) execute function agent_cron.seal_before_input_change();
create trigger devices_seal_before_delete before delete on public.devices
  for each row when (old.plant_id is not null) execute function agent_cron.seal_before_input_change();

revoke all on function agent_cron.guard_care_day(), agent_cron.lock_care_inputs(),
  agent_cron.seal_care_days(uuid), agent_cron.seal_before_input_change()
  from public, anon, authenticated, service_role;

create or replace function public.apply_retention() returns void
  language plpgsql security definer set search_path = '' as $$
begin
  perform pg_catalog.pg_advisory_xact_lock(727001);
  perform pg_catalog.set_config('lock_timeout', '60s', true);
  lock table public.readings in share row exclusive mode;
  perform agent_cron.seal_care_days(p.id) from public.plants p;
  perform agent_cron.apply_retention();
end $$;
