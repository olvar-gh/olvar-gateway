create extension if not exists pg_net with schema extensions;

alter table public.agent_state add column tick_lease_until timestamptz;

create function public.agent_tick_claim(p_plant_id uuid, p_seconds integer default 240) returns boolean
  language plpgsql volatile security invoker set search_path = '' as $$
declare
  v_claimed boolean;
begin
  if p_seconds is null or p_seconds < 1 or p_seconds > 900 then
    raise exception 'invalid_seconds' using errcode = '22023';
  end if;
  insert into public.agent_state as s (plant_id, tick_lease_until)
  values (p_plant_id, pg_catalog.clock_timestamp() + pg_catalog.make_interval(secs => p_seconds))
  on conflict (plant_id) do update set tick_lease_until = excluded.tick_lease_until
    where s.tick_lease_until is null or s.tick_lease_until <= pg_catalog.clock_timestamp()
  returning true into v_claimed;
  return coalesce(v_claimed, false);
end $$;

create function public.agent_tick_release(p_plant_id uuid) returns void
  language sql volatile security invoker set search_path = '' as $$
  update public.agent_state set tick_lease_until = null where plant_id = p_plant_id
$$;

revoke all on function public.agent_tick_claim(uuid, integer), public.agent_tick_release(uuid)
  from public, anon, authenticated;
grant execute on function public.agent_tick_claim(uuid, integer), public.agent_tick_release(uuid) to service_role;

create function agent_cron.link_announcement() returns trigger
  language plpgsql security invoker set search_path = '' as $$
begin
  if new.trigger = 'reminder' then
    update public.reminders
       set sent_at = new.created_at, sent_message_id = new.id
     where plant_id = new.plant_id and id = (new.payload ->> 'reminder_id')::bigint
       and kind = new.payload ->> 'care_kind' and due_at <= new.created_at
       and sent_at is null and cancelled_at is null;
    if not found then
      raise exception 'reminder_not_pending' using errcode = 'P0R01';
    end if;
  elsif new.trigger = 'insight' then
    update public.insights set message_id = new.id
     where plant_id = new.plant_id and id = (new.payload ->> 'insight_id')::bigint and message_id is null;
    if not found then
      raise exception 'insight_not_pending' using errcode = 'P0I01';
    end if;
  end if;
  return new;
end $$;
revoke all on function agent_cron.link_announcement() from public, anon, authenticated, service_role;
create trigger chat_messages_link_announcement after insert on public.chat_messages
  for each row when (new.trigger in ('reminder', 'insight')) execute function agent_cron.link_announcement();

create function agent_cron.agent_tick_dispatch() returns bigint
  language plpgsql volatile security definer set search_path = '' as $$
declare
  v_url text;
  v_secret text;
begin
  select ds.decrypted_secret into v_url from vault.decrypted_secrets ds
    where ds.name = 'olvar_agent_tick_url' order by ds.updated_at desc nulls last limit 1;
  select ds.decrypted_secret into v_secret from vault.decrypted_secrets ds
    where ds.name = 'olvar_agent_tick_secret' order by ds.updated_at desc nulls last limit 1;
  if coalesce(pg_catalog.btrim(v_url), '') = '' or coalesce(v_secret, '') = '' then
    return null;
  end if;
  return net.http_post(
    url := pg_catalog.btrim(v_url),
    body := '{}'::jsonb,
    headers := pg_catalog.jsonb_build_object('Content-Type', 'application/json', 'x-agent-tick-secret', v_secret),
    timeout_milliseconds := 120000
  );
end $$;

revoke all on function agent_cron.agent_tick_dispatch() from public, anon, authenticated, service_role;

select cron.schedule('olvar-agent-tick', '*/5 * * * *', $$select agent_cron.agent_tick_dispatch()$$);
