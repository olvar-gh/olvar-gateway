create table agent_private.device_links (
  device_id text primary key references public.devices(id) on delete cascade,
  linked_at timestamptz not null
);
alter table agent_private.device_links enable row level security;
revoke all on agent_private.device_links from public, anon, authenticated, service_role;

insert into agent_private.device_links (device_id, linked_at)
select id, created_at from public.devices where plant_id is not null;

create function agent_private.care_days_recomputable_from(p_plant_id uuid) returns date
  language sql stable security invoker set search_path = '' as $$
  select greatest((s.sealed_before at time zone p.timezone)::date,
                  (coalesce((select min(r.recorded_at) from public.readings r
                              where r.device_id = d.id and r.clock_source in ('ntp','backfilled')),
                            l.linked_at, d.created_at) at time zone p.timezone)::date)
    from public.plants p
    join public.devices d on d.plant_id = p.id
    left join public.rollup_seals s on s.device_id = d.id
    left join agent_private.device_links l on l.device_id = d.id
   where p.id = p_plant_id
$$;
revoke all on function agent_private.care_days_recomputable_from(uuid)
  from public, anon, authenticated, service_role;

create function agent_cron.reopen_recomputable_care_days(p_plant_id uuid) returns void
  language plpgsql security definer set search_path = '' as $$
begin
  perform pg_catalog.pg_advisory_xact_lock(727001);
  delete from agent_private.care_day_records c
   where c.plant_id = p_plant_id
     and c.day >= agent_private.care_days_recomputable_from(p_plant_id);
end $$;
revoke all on function agent_cron.reopen_recomputable_care_days(uuid)
  from public, anon, authenticated, service_role;

create or replace function agent_cron.rebuild_care_days_on_calibration_change() returns trigger
  language plpgsql security definer set search_path = '' as $$
begin
  if new.plant_id is not null then
    perform agent_cron.reopen_recomputable_care_days(new.plant_id);
  end if;
  return null;
end $$;

create or replace function agent_cron.rebuild_care_days_on_timezone_change() returns trigger
  language plpgsql security definer set search_path = '' as $$
begin
  perform agent_cron.reopen_recomputable_care_days(new.id);
  return null;
end $$;

create function agent_cron.reopen_care_days_on_threshold_change() returns trigger
  language plpgsql security definer set search_path = '' as $$
begin
  perform agent_cron.reopen_recomputable_care_days(new.id);
  return null;
end $$;
revoke all on function agent_cron.reopen_care_days_on_threshold_change()
  from public, anon, authenticated, service_role;
create trigger plants_reopen_care_days_on_threshold_change
  after update of threshold_overrides, profile_id on public.plants
  for each row when (old.threshold_overrides is distinct from new.threshold_overrides
                     or old.profile_id is distinct from new.profile_id)
  execute function agent_cron.reopen_care_days_on_threshold_change();

create function agent_cron.reopen_care_days_on_preset_change() returns trigger
  language plpgsql security definer set search_path = '' as $$
begin
  perform agent_cron.reopen_recomputable_care_days(p.id)
     from public.plants p where p.profile_id = new.id;
  return null;
end $$;
revoke all on function agent_cron.reopen_care_days_on_preset_change()
  from public, anon, authenticated, service_role;
create trigger plant_profiles_reopen_care_days_on_preset_change
  after update of thresholds on public.plant_profiles
  for each row when (old.thresholds is distinct from new.thresholds)
  execute function agent_cron.reopen_care_days_on_preset_change();

create function agent_cron.reopen_care_days_on_device_link() returns trigger
  language plpgsql security definer set search_path = '' as $$
begin
  if new.plant_id is null then
    delete from agent_private.device_links where device_id = new.id;
  else
    insert into agent_private.device_links (device_id, linked_at) values (new.id, now())
    on conflict (device_id) do update set linked_at = excluded.linked_at;
    perform agent_cron.reopen_recomputable_care_days(new.plant_id);
  end if;
  if tg_op = 'UPDATE' and old.plant_id is not null then
    perform agent_cron.reopen_recomputable_care_days(old.plant_id);
  end if;
  return null;
end $$;
revoke all on function agent_cron.reopen_care_days_on_device_link()
  from public, anon, authenticated, service_role;
create trigger devices_reopen_care_days_on_link after insert on public.devices
  for each row when (new.plant_id is not null)
  execute function agent_cron.reopen_care_days_on_device_link();
create trigger devices_reopen_care_days_on_relink after update of plant_id on public.devices
  for each row when (old.plant_id is distinct from new.plant_id)
  execute function agent_cron.reopen_care_days_on_device_link();

create or replace function agent_cron.invalidate_late_care_days() returns trigger
  language plpgsql security definer set search_path = '' as $$
begin
  delete from agent_private.care_day_records c using (
    select p.id, greatest(min((greatest(r.recorded_at - interval '3 minutes', s.sealed_before)
                                 at time zone p.timezone)::date),
                          agent_private.care_days_recomputable_from(p.id)) as first_day
    from new_readings r join public.devices d on d.id = r.device_id
    join public.plants p on p.id = d.plant_id
    left join public.rollup_seals s on s.device_id = d.id
    where r.clock_source in ('ntp','backfilled')
      and r.recorded_at >= coalesce(s.sealed_before, '-infinity')
    group by p.id
  ) late where c.plant_id = late.id and c.day >= late.first_day;
  return null;
end $$;
