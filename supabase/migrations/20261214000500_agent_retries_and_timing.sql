create table agent_private.reminder_requests (
  plant_id uuid not null references public.plants(id) on delete cascade,
  idempotency_key text not null check (char_length(idempotency_key) between 8 and 64),
  reminder_id bigint not null unique references public.reminders(id) on delete cascade,
  primary key (plant_id, idempotency_key)
);
alter table agent_private.reminder_requests enable row level security;
revoke all on agent_private.reminder_requests from public, anon, authenticated, service_role;

alter function public.reminder_set(uuid, uuid, timestamptz, bigint, text) set schema agent_cron;
revoke all on function agent_cron.reminder_set(uuid, uuid, timestamptz, bigint, text)
  from public, anon, authenticated, service_role;

create function public.reminder_set(p_owner_id uuid, p_plant_id uuid, p_due_at timestamptz,
                                    p_source_message_id bigint, p_kind text default null,
                                    p_idempotency_key text default null)
  returns public.reminders
  language plpgsql security definer set search_path = '' as $$
declare
  v_row public.reminders;
begin
  if p_idempotency_key is null then
    return agent_cron.reminder_set(p_owner_id, p_plant_id, p_due_at, p_source_message_id, p_kind);
  end if;
  perform 1 from public.plants where id = p_plant_id and owner_id = p_owner_id for update;
  if not found then
    raise exception 'plant_not_found' using errcode = 'P0002';
  end if;
  if char_length(p_idempotency_key) not between 8 and 64 then
    raise exception 'invalid_idempotency_key' using errcode = '22023';
  end if;
  select r.* into v_row from agent_private.reminder_requests q
    join public.reminders r on r.id = q.reminder_id and r.plant_id = q.plant_id
   where q.plant_id = p_plant_id and q.idempotency_key = p_idempotency_key;
  if found then
    return v_row;
  end if;
  v_row := agent_cron.reminder_set(p_owner_id, p_plant_id, p_due_at, p_source_message_id, p_kind);
  insert into agent_private.reminder_requests (plant_id, idempotency_key, reminder_id)
  values (p_plant_id, p_idempotency_key, v_row.id);
  return v_row;
end $$;
revoke all on function public.reminder_set(uuid, uuid, timestamptz, bigint, text, text)
  from public, anon, authenticated;
grant execute on function public.reminder_set(uuid, uuid, timestamptz, bigint, text, text) to service_role;

create function public.agent_quiet_at(p_plant_id uuid, p_now timestamptz) returns boolean
  language sql stable security invoker set search_path = '' as $$
  select agent_private.is_quiet((p_now at time zone p.timezone)::time, a.quiet_start, a.quiet_end)
    from public.plants p join public.agent_settings a on a.plant_id = p.id
   where p.id = p_plant_id
$$;
revoke all on function public.agent_quiet_at(uuid, timestamptz) from public, anon, authenticated;
grant execute on function public.agent_quiet_at(uuid, timestamptz) to service_role;

create function agent_cron.rebuild_care_days_on_calibration_change() returns trigger
  language plpgsql security definer set search_path = '' as $$
begin
  perform pg_catalog.pg_advisory_xact_lock(727001);
  delete from agent_private.care_day_records c
   using public.plants p left join public.rollup_seals s on s.device_id = new.id
   where p.id = new.plant_id and c.plant_id = p.id
     and c.day >= coalesce((s.sealed_before at time zone p.timezone)::date, '-infinity'::date);
  return null;
end $$;
revoke all on function agent_cron.rebuild_care_days_on_calibration_change()
  from public, anon, authenticated, service_role;
create trigger devices_rebuild_care_days_on_calibration_change
  after update of soil_dry_raw, soil_wet_raw on public.devices
  for each row when (old.soil_dry_raw is distinct from new.soil_dry_raw
                     or old.soil_wet_raw is distinct from new.soil_wet_raw)
  execute function agent_cron.rebuild_care_days_on_calibration_change();
