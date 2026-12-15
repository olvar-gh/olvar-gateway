create or replace function agent_cron.guard_care_day() returns trigger
  language plpgsql security definer set search_path = '' as $$
begin
  if tg_op = 'INSERT' then
    if exists (select 1 from agent_private.care_day_records where plant_id = new.plant_id and day = new.day) then
      return null;
    end if;
    return new;
  end if;
  if tg_op = 'DELETE' and tg_level = 'ROW' then
    if not exists (select 1 from public.plants where id = old.plant_id) then
      return old;
    end if;
  end if;
  raise exception 'care_day_is_final' using errcode = '55000';
end $$;

create or replace function agent_cron.seal_before_input_change() returns trigger
  language plpgsql security definer set search_path = '' as $$
begin
  if tg_table_name = 'plants' then
    perform agent_cron.seal_care_days(old.id);
    return new;
  end if;
  if tg_table_name = 'plant_profiles' then
    perform agent_cron.seal_care_days(p.id) from public.plants p where p.profile_id = old.id;
    return new;
  end if;
  if tg_op = 'INSERT' then
    perform agent_cron.seal_care_days(new.plant_id);
    return new;
  end if;
  if old.plant_id is not null then
    perform agent_cron.seal_care_days(old.plant_id);
  end if;
  if tg_op = 'DELETE' then
    return old;
  end if;
  if new.plant_id is not null and new.plant_id is distinct from old.plant_id then
    perform agent_cron.seal_care_days(new.plant_id);
  end if;
  return new;
end $$;

drop trigger devices_lock_care_inputs on public.devices;
create trigger devices_lock_care_inputs
  before insert or delete or update of plant_id, soil_dry_raw, soil_wet_raw on public.devices
  for each statement execute function agent_cron.lock_care_inputs();
