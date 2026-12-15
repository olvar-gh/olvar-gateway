update public.agent_settings set quiet_start = '00:00' where quiet_start = '24:00';
update public.agent_settings set quiet_end = '00:00' where quiet_end = '24:00';
alter table public.agent_settings
  add constraint agent_settings_quiet_within_day check (quiet_start < '24:00' and quiet_end < '24:00');

create function agent_cron.rebuild_care_days_on_timezone_change() returns trigger
  language plpgsql security definer set search_path = '' as $$
begin
  delete from agent_private.care_day_records c
   where c.plant_id = new.id
     and c.day >= coalesce((
       select least(min((s.sealed_before at time zone old.timezone)::date),
                    min((s.sealed_before at time zone new.timezone)::date))
         from public.devices d join public.rollup_seals s on s.device_id = d.id
        where d.plant_id = new.id), '-infinity'::date);
  return null;
end $$;
revoke all on function agent_cron.rebuild_care_days_on_timezone_change() from public, anon, authenticated, service_role;
create trigger plants_rebuild_care_days_on_timezone_change after update of timezone on public.plants
  for each row when (old.timezone is distinct from new.timezone)
  execute function agent_cron.rebuild_care_days_on_timezone_change();
