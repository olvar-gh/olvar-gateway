drop trigger devices_lock_care_inputs on public.devices;
create trigger devices_lock_care_inputs
  before delete or update of plant_id, soil_dry_raw, soil_wet_raw, owner_id on public.devices
  for each statement execute function agent_cron.lock_care_inputs();
drop trigger devices_seal_care_days on public.devices;
create trigger devices_seal_care_days before update of plant_id, soil_dry_raw, soil_wet_raw, owner_id on public.devices
  for each row when (old.plant_id is distinct from new.plant_id
                     or old.soil_dry_raw is distinct from new.soil_dry_raw
                     or old.soil_wet_raw is distinct from new.soil_wet_raw
                     or old.owner_id is distinct from new.owner_id)
  execute function agent_cron.seal_before_input_change();

drop trigger plants_lock_care_inputs on public.plants;
create trigger plants_lock_care_inputs
  before update of timezone, threshold_overrides, profile_id, created_at, owner_id on public.plants
  for each statement execute function agent_cron.lock_care_inputs();
drop trigger plants_seal_care_days on public.plants;
create trigger plants_seal_care_days
  before update of timezone, threshold_overrides, profile_id, created_at, owner_id on public.plants
  for each row when (old.timezone is distinct from new.timezone
                     or old.threshold_overrides is distinct from new.threshold_overrides
                     or old.profile_id is distinct from new.profile_id
                     or old.created_at is distinct from new.created_at
                     or old.owner_id is distinct from new.owner_id)
  execute function agent_cron.seal_before_input_change();

create function agent_cron.save_care_day_backlog() returns void
  language plpgsql security definer set search_path = '' as $$
begin
  perform pg_catalog.pg_advisory_xact_lock(727001);
  perform pg_catalog.pg_advisory_xact_lock(727002);
  perform agent_cron.seal_care_days(p.id) from public.plants p order by p.id;
end $$;
revoke all on function agent_cron.save_care_day_backlog() from public, anon, authenticated, service_role;

grant execute on function public.apply_retention() to service_role;

set local statement_timeout = '30min';
select agent_cron.save_care_day_backlog();
