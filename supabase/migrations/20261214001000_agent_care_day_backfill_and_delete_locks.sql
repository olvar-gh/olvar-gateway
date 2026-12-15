create or replace function agent_cron.lock_care_inputs() returns trigger
  language plpgsql security invoker set search_path = '' as $$
begin
  perform pg_catalog.pg_advisory_xact_lock(727001);
  perform pg_catalog.pg_advisory_xact_lock(727002);
  return null;
end $$;

create trigger plants_lock_before_delete before delete on public.plants
  for each statement execute function agent_cron.lock_care_inputs();

create or replace function agent_cron.seal_care_days(p_plant_id uuid) returns void
  language plpgsql security definer set search_path = '' as $$
declare
  plant public.plants;
  today date;
  last_day date;
begin
  perform pg_catalog.pg_advisory_xact_lock(727002);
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

create function agent_cron.seal_before_late_reading() returns trigger
  language plpgsql security definer set search_path = '' as $$
begin
  perform agent_cron.seal_care_days(p.id)
    from public.devices d join public.plants p on p.id = d.plant_id
   where d.id = new.device_id
     and (new.recorded_at at time zone p.timezone)::date < (new.received_at at time zone p.timezone)::date;
  return new;
end $$;

revoke all on function agent_cron.seal_before_late_reading() from public, anon, authenticated, service_role;

create trigger readings_seal_before_backfill before insert on public.readings
  for each row when (new.clock_source in ('ntp','backfilled') and new.recorded_at < new.received_at)
  execute function agent_cron.seal_before_late_reading();
