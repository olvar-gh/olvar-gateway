alter table public.chat_messages
  add column kind text not null default 'text',
  add column payload jsonb not null default '{}'::jsonb,
  add column trigger text,
  add column dedupe_key text;

update public.chat_messages set trigger = 'reply' where role = 'plant' and trigger is null;

alter table public.chat_messages drop constraint chat_messages_check;
alter table public.chat_messages drop constraint chat_messages_role_check;

alter table public.chat_messages
  add constraint chat_messages_role_check check (role in ('user', 'plant', 'event')),
  add constraint chat_messages_kind_check check (kind in ('text', 'care_prompt', 'care_logged', 'event')),
  add constraint chat_messages_trigger_check check (
    trigger in ('reply', 'welcome', 'check_in', 'mood_change', 'care_thanks', 'reminder', 'summary', 'insight')),
  add constraint chat_messages_payload_object check (jsonb_typeof(payload) = 'object'),
  add constraint chat_messages_dedupe_key_check check (char_length(dedupe_key) between 1 and 120),
  add constraint chat_messages_user_shape check (
    role <> 'user' or (kind in ('text', 'care_logged') and trigger is null and reply_to is null)),
  add constraint chat_messages_plant_shape check (
    role <> 'plant' or (kind in ('text', 'care_prompt') and trigger is not null
                        and (trigger = 'reply') = (reply_to is not null))),
  add constraint chat_messages_event_shape check (
    role <> 'event' or (kind = 'event' and trigger is null and reply_to is null)),
  add constraint chat_messages_payload_shape check (
    case kind
      when 'care_prompt' then payload ?& array['care_kind', 'title', 'body', 'actions']
                              and jsonb_typeof(payload -> 'actions') = 'array'
      when 'care_logged' then payload ?& array['kinds', 'occurred_at', 'event_ids']
                              and jsonb_typeof(payload -> 'kinds') = 'array'
                              and jsonb_typeof(payload -> 'event_ids') = 'array'
      when 'event' then payload ?& array['label', 'kinds', 'occurred_at']
                        and jsonb_typeof(payload -> 'kinds') = 'array'
      else true
    end);

create function public.chat_messages_defaults() returns trigger
  language plpgsql set search_path = '' as $$
begin
  if new.role = 'plant' and new.trigger is null and new.reply_to is not null then
    new.trigger := 'reply';
  end if;
  return new;
end $$;
revoke execute on function public.chat_messages_defaults() from public, anon, authenticated;
create trigger chat_messages_defaults before insert on public.chat_messages
  for each row execute function public.chat_messages_defaults();

create unique index chat_messages_dedupe_idx on public.chat_messages (plant_id, dedupe_key) where dedupe_key is not null;
create unique index chat_messages_care_thanks_idx on public.chat_messages (plant_id, (payload -> 'care_event_ids'))
  where trigger = 'care_thanks';
create index chat_messages_plant_id_idx on public.chat_messages (plant_id, id desc);
create index chat_messages_plant_trigger_idx on public.chat_messages (plant_id, trigger, created_at desc)
  where trigger is not null;

create or replace function public.chat_admit(p_owner_id uuid, p_plant_id uuid, p_content text)
  returns public.chat_messages
  language plpgsql security definer set search_path = '' as $$
declare
  v_now timestamptz;
  v_retry double precision := 0;
  v_row public.chat_messages;
begin
  if p_content is null or char_length(p_content) not between 1 and 1000 then
    raise exception 'message must be 1-1000 characters' using errcode = '22023';
  end if;

  perform 1 from public.plants where id = p_plant_id and owner_id = p_owner_id for update;
  if not found then
    raise exception 'plant_not_found' using errcode = 'P0002';
  end if;
  v_now := clock_timestamp();

  select greatest(
           coalesce((select extract(epoch from m.created_at + interval '5 minutes' - v_now)
                     from public.chat_messages m
                     where m.plant_id = p_plant_id and m.role = 'user' and m.kind = 'text'
                       and m.created_at > v_now - interval '5 minutes'
                     order by m.created_at desc offset 9 limit 1), 0),
           coalesce((select extract(epoch from m.created_at + interval '24 hours' - v_now)
                     from public.chat_messages m
                     where m.plant_id = p_plant_id and m.role = 'user' and m.kind = 'text'
                       and m.created_at > v_now - interval '24 hours'
                     order by m.created_at desc offset 199 limit 1), 0))
    into v_retry;

  if v_retry > 0 then
    raise exception 'rate_limited' using errcode = 'P0429', detail = greatest(1, ceil(v_retry))::integer::text;
  end if;

  insert into public.chat_messages (plant_id, role, content, created_at)
  values (p_plant_id, 'user', p_content, v_now)
  returning * into v_row;
  return v_row;
end $$;
revoke execute on function public.chat_admit(uuid, uuid, text) from public, anon, authenticated;
grant execute on function public.chat_admit(uuid, uuid, text) to service_role;

alter table public.plants add column chat_last_read_id bigint check (chat_last_read_id > 0);

update public.plants p set chat_last_read_id = m.max_id
from (select plant_id, max(id) as max_id from public.chat_messages group by plant_id) m
where m.plant_id = p.id and p.chat_last_read_id is null;

create function public.mark_chat_read(p_plant_id uuid, p_message_id bigint) returns bigint
  language plpgsql security definer set search_path = '' as $$
declare
  v_last bigint;
begin
  perform 1 from public.plants where id = p_plant_id and owner_id = (select auth.uid());
  if not found then
    raise exception 'plant_not_found' using errcode = 'P0002';
  end if;
  if not exists (select 1 from public.chat_messages where id = p_message_id and plant_id = p_plant_id) then
    raise exception 'message_not_found' using errcode = '22023';
  end if;
  update public.plants
     set chat_last_read_id = greatest(coalesce(chat_last_read_id, 0), p_message_id)
   where id = p_plant_id
  returning chat_last_read_id into v_last;
  return v_last;
end $$;
revoke execute on function public.mark_chat_read(uuid, bigint) from public, anon;
grant execute on function public.mark_chat_read(uuid, bigint) to authenticated, service_role;

create view public.chat_unread_v with (security_invoker = true) as
  select p.id as plant_id,
         p.chat_last_read_id as last_read_id,
         (select count(*)::integer from public.chat_messages m
           where m.plant_id = p.id and m.role = 'plant' and m.id > coalesce(p.chat_last_read_id, 0)) as unread_count,
         (select min(m.id) from public.chat_messages m
           where m.plant_id = p.id and m.role = 'plant' and m.id > coalesce(p.chat_last_read_id, 0)) as first_unread_id
  from public.plants p;
revoke all on public.chat_unread_v from public, anon, authenticated;
grant select on public.chat_unread_v to authenticated, service_role;

create table public.care_events (
  id bigint generated always as identity primary key,
  plant_id uuid not null references public.plants(id) on delete cascade,
  kind text not null check (kind in ('watered', 'misted', 'fertilised', 'repotted', 'moved')),
  note text check (char_length(note) between 1 and 200),
  occurred_at timestamptz not null,
  source text not null check (source in ('chat', 'quick_action', 'notification')),
  source_message_id bigint references public.chat_messages(id) on delete set null,
  created_at timestamptz not null default now()
);
create index care_events_plant_time_idx on public.care_events (plant_id, occurred_at desc);
create index care_events_plant_kind_time_idx on public.care_events (plant_id, kind, occurred_at desc);
create index care_events_source_message_idx on public.care_events (source_message_id) where source_message_id is not null;

create table public.agent_settings (
  plant_id uuid primary key references public.plants(id) on delete cascade,
  check_in_mode text not null default 'morning_evening'
    check (check_in_mode in ('changes_only', 'morning_evening', 'three_daily')),
  quiet_start time not null default '22:00',
  quiet_end time not null default '07:00',
  notify_care boolean not null default true,
  notify_morning boolean not null default true,
  notify_weekly_insight boolean not null default true,
  show_on_lock_screen boolean not null default true,
  updated_at timestamptz not null default now(),
  check (date_part('second', quiet_start) = 0 and date_part('second', quiet_end) = 0)
);

create function public.agent_settings_touch() returns trigger
  language plpgsql set search_path = '' as $$
begin
  new.updated_at := now();
  return new;
end $$;
revoke execute on function public.agent_settings_touch() from public, anon, authenticated;
create trigger agent_settings_touch before update on public.agent_settings
  for each row execute function public.agent_settings_touch();

create function public.create_agent_settings() returns trigger
  language plpgsql security definer set search_path = '' as $$
begin
  insert into public.agent_settings (plant_id) values (new.id) on conflict (plant_id) do nothing;
  return new;
end $$;
revoke execute on function public.create_agent_settings() from public, anon, authenticated;
create trigger plants_create_agent_settings after insert on public.plants
  for each row execute function public.create_agent_settings();

insert into public.agent_settings (plant_id) select id from public.plants on conflict (plant_id) do nothing;

create table public.reminders (
  id bigint generated always as identity primary key,
  plant_id uuid not null references public.plants(id) on delete cascade,
  kind text not null check (kind in ('watered', 'misted', 'fertilised', 'repotted', 'moved')),
  due_at timestamptz not null,
  source_message_id bigint references public.chat_messages(id) on delete set null,
  created_at timestamptz not null default now(),
  sent_at timestamptz,
  sent_message_id bigint references public.chat_messages(id) on delete set null,
  cancelled_at timestamptz,
  check (sent_at is null or cancelled_at is null)
);
create unique index reminders_pending_idx on public.reminders (plant_id, kind)
  where sent_at is null and cancelled_at is null;
create index reminders_due_idx on public.reminders (due_at) where sent_at is null and cancelled_at is null;
create index reminders_source_message_idx on public.reminders (source_message_id) where source_message_id is not null;

create table public.insights (
  id bigint generated always as identity primary key,
  plant_id uuid not null references public.plants(id) on delete cascade,
  kind text not null check (kind in ('soil_drying', 'light', 'temperature', 'humidity', 'care_rhythm', 'general')),
  title text not null check (char_length(title) between 1 and 80),
  body text not null check (char_length(body) between 1 and 600),
  period_start date not null,
  period_end date not null,
  message_id bigint references public.chat_messages(id) on delete set null,
  created_at timestamptz not null default now(),
  read_at timestamptz,
  check (period_end >= period_start),
  constraint insights_one_per_period unique (plant_id, period_start)
);
create index insights_plant_time_idx on public.insights (plant_id, created_at desc);

create function public.mark_insight_read(p_insight_id bigint) returns public.insights
  language plpgsql security definer set search_path = '' as $$
declare
  v_row public.insights;
begin
  update public.insights i
     set read_at = coalesce(i.read_at, now())
   where i.id = p_insight_id
     and i.plant_id in (select p.id from public.plants p where p.owner_id = (select auth.uid()))
  returning i.* into v_row;
  if v_row.id is null then
    raise exception 'insight_not_found' using errcode = 'P0002';
  end if;
  return v_row;
end $$;
revoke execute on function public.mark_insight_read(bigint) from public, anon;
grant execute on function public.mark_insight_read(bigint) to authenticated, service_role;

create table public.push_subscriptions (
  id bigint generated always as identity primary key,
  owner_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  platform text not null check (platform in ('ios', 'web')),
  token text not null unique check (char_length(token) between 1 and 2048),
  keys jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now(),
  disabled_at timestamptz,
  constraint push_subscriptions_token_shape check (
    case platform
      when 'ios' then token ~ '^[0-9a-f]{64,200}$' and keys = '{}'::jsonb
      when 'web' then token ~ '^https://' and keys ?& array['p256dh', 'auth']
                      and jsonb_typeof(keys -> 'p256dh') = 'string' and jsonb_typeof(keys -> 'auth') = 'string'
    end)
);
create index push_subscriptions_owner_idx on public.push_subscriptions (owner_id) where disabled_at is null;

create function public.register_push(p_platform text, p_token text, p_keys jsonb default '{}'::jsonb)
  returns public.push_subscriptions
  language plpgsql security definer set search_path = '' as $$
declare
  v_owner uuid := (select auth.uid());
  v_row public.push_subscriptions;
begin
  if v_owner is null then
    raise exception 'not_signed_in' using errcode = '42501';
  end if;
  if p_platform = 'ios' then
    p_token := lower(p_token);
  end if;
  begin
    insert into public.push_subscriptions as s (owner_id, platform, token, keys)
    values (v_owner, p_platform, p_token, coalesce(p_keys, '{}'::jsonb))
    on conflict (token) do update
      set owner_id = excluded.owner_id, platform = excluded.platform, keys = excluded.keys,
          last_seen_at = now(), disabled_at = null
    returning s.* into v_row;
  exception when check_violation or not_null_violation then
    raise exception 'invalid_subscription' using errcode = '22023';
  end;
  return v_row;
end $$;
revoke execute on function public.register_push(text, text, jsonb) from public, anon;
grant execute on function public.register_push(text, text, jsonb) to authenticated, service_role;

create function public.unregister_push(p_token text) returns boolean
  language plpgsql security definer set search_path = '' as $$
declare
  v_n integer;
begin
  delete from public.push_subscriptions
   where token in (p_token, lower(p_token)) and owner_id = (select auth.uid());
  get diagnostics v_n = row_count;
  return v_n > 0;
end $$;
revoke execute on function public.unregister_push(text) from public, anon;
grant execute on function public.unregister_push(text) to authenticated, service_role;

create table public.agent_state (
  plant_id uuid primary key references public.plants(id) on delete cascade,
  last_mood text check (last_mood in ('thriving', 'thirsty', 'needs_light', 'too_cold', 'too_warm', 'resting',
                                      'uneasy', 'offline', 'no_data')),
  last_mood_since timestamptz,
  held_needs text[] not null default '{}',
  last_tick_at timestamptz,
  updated_at timestamptz not null default now()
);

create table public.care_log_requests (
  plant_id uuid not null references public.plants(id) on delete cascade,
  idempotency_key text not null check (char_length(idempotency_key) between 8 and 64),
  event_ids bigint[] not null default '{}',
  message_ids bigint[] not null default '{}',
  created_at timestamptz not null default now(),
  primary key (plant_id, idempotency_key)
);
create index care_log_requests_created_idx on public.care_log_requests (created_at);

create function public.care_event_label(p_kinds text[], p_at timestamptz, p_timezone text) returns text
  language sql stable parallel safe set search_path = '' as $$
  with w as (
    select k.ord,
           case when k.ord = 1 then pg_catalog.initcap(k.kind) else k.kind end as word,
           pg_catalog.cardinality(p_kinds) as n
    from unnest(p_kinds) with ordinality as k(kind, ord)
  )
  select pg_catalog.string_agg(
           case when w.ord = 1 then w.word when w.ord = w.n then ' and ' || w.word else ', ' || w.word end,
           '' order by w.ord)
         || ', ' || pg_catalog.to_char(p_at at time zone p_timezone, 'HH24:MI')
  from w $$;
revoke execute on function public.care_event_label(text[], timestamptz, text) from public, anon;
grant execute on function public.care_event_label(text[], timestamptz, text) to authenticated, service_role;

create function public.care_log_apply(
  p_owner_id uuid, p_plant_id uuid, p_kinds text[], p_occurred_at timestamptz default null, p_note text default null,
  p_source text default null, p_source_message_id bigint default null, p_idempotency_key text default null)
  returns jsonb
  language plpgsql security definer set search_path = '' as $$
declare
  v_tz text;
  v_now timestamptz := now();
  v_at timestamptz := coalesce(p_occurred_at, now());
  v_source text;
  v_kinds text[];
  v_req public.care_log_requests;
  v_event_ids bigint[];
  v_message_ids bigint[] := '{}';
  v_id bigint;
begin
  select p.timezone into v_tz from public.plants p where p.id = p_plant_id and p.owner_id = p_owner_id for update;
  if not found then
    raise exception 'plant_not_found' using errcode = 'P0002';
  end if;

  if p_idempotency_key is not null then
    select * into v_req from public.care_log_requests where plant_id = p_plant_id and idempotency_key = p_idempotency_key;
    if found then
      return jsonb_build_object(
        'replayed', true,
        'events', coalesce((select jsonb_agg(to_jsonb(e) order by e.id) from public.care_events e
                            where e.id = any (v_req.event_ids)), '[]'::jsonb),
        'messages', coalesce((select jsonb_agg(to_jsonb(m) order by m.id) from public.chat_messages m
                              where m.id = any (v_req.message_ids)), '[]'::jsonb));
    end if;
    if char_length(p_idempotency_key) not between 8 and 64 then
      raise exception 'invalid_idempotency_key' using errcode = '22023';
    end if;
  end if;

  if p_kinds is null or cardinality(p_kinds) not between 1 and 5
     or array_position(p_kinds, null) is not null
     or (select count(distinct k) from unnest(p_kinds) k) <> cardinality(p_kinds)
     or not (p_kinds <@ array['watered', 'misted', 'fertilised', 'repotted', 'moved']) then
    raise exception 'invalid_kinds' using errcode = '22023';
  end if;
  select array_agg(k order by array_position(array['watered', 'misted', 'fertilised', 'repotted', 'moved'], k))
    into v_kinds from unnest(p_kinds) k;

  if v_at > v_now + interval '1 minute' or v_at < v_now - interval '7 days' then
    raise exception 'invalid_occurred_at' using errcode = '22023';
  end if;
  v_at := least(v_at, v_now);

  if p_note is not null and char_length(p_note) not between 1 and 200 then
    raise exception 'invalid_note' using errcode = '22023';
  end if;

  v_source := coalesce(p_source, case when p_source_message_id is null then 'quick_action' else 'chat' end);
  if v_source not in ('chat', 'quick_action', 'notification') then
    raise exception 'invalid_source' using errcode = '22023';
  end if;

  if p_source_message_id is not null and not exists (
       select 1 from public.chat_messages
        where id = p_source_message_id and plant_id = p_plant_id and kind = 'care_prompt') then
    raise exception 'invalid_source_message' using errcode = '22023';
  end if;

  with ins as (
    insert into public.care_events (plant_id, kind, note, occurred_at, source, source_message_id)
    select p_plant_id, k, p_note, v_at, v_source, p_source_message_id from unnest(v_kinds) with ordinality as t(k, ord)
    order by t.ord
    returning id)
  select array_agg(id order by id) into v_event_ids from ins;

  insert into public.chat_messages (plant_id, role, kind, content, payload)
  values (p_plant_id, 'event', 'event', public.care_event_label(v_kinds, v_at, v_tz),
          jsonb_build_object('label', public.care_event_label(v_kinds, v_at, v_tz), 'kinds', to_jsonb(v_kinds),
                             'occurred_at', v_at, 'event_ids', to_jsonb(v_event_ids)))
  returning id into v_id;
  v_message_ids := v_message_ids || v_id;

  if p_source_message_id is not null then
    insert into public.chat_messages (plant_id, role, kind, content, payload)
    values (p_plant_id, 'user', 'care_logged',
            'Logged: ' || pg_catalog.array_to_string(v_kinds, ', '),
            jsonb_build_object('kinds', to_jsonb(v_kinds), 'occurred_at', v_at, 'event_ids', to_jsonb(v_event_ids),
                               'source_message_id', p_source_message_id))
    returning id into v_id;
    v_message_ids := v_message_ids || v_id;
  end if;

  update public.reminders set cancelled_at = v_now
   where plant_id = p_plant_id and kind = any (v_kinds) and sent_at is null and cancelled_at is null;

  if p_idempotency_key is not null then
    insert into public.care_log_requests (plant_id, idempotency_key, event_ids, message_ids)
    values (p_plant_id, p_idempotency_key, v_event_ids, v_message_ids);
  end if;

  return jsonb_build_object(
    'replayed', false,
    'events', (select jsonb_agg(to_jsonb(e) order by e.id) from public.care_events e where e.id = any (v_event_ids)),
    'messages', (select jsonb_agg(to_jsonb(m) order by m.id) from public.chat_messages m where m.id = any (v_message_ids)));
end $$;
revoke execute on function public.care_log_apply(uuid, uuid, text[], timestamptz, text, text, bigint, text)
  from public, anon, authenticated;
grant execute on function public.care_log_apply(uuid, uuid, text[], timestamptz, text, text, bigint, text) to service_role;

create function public.reminder_set(p_owner_id uuid, p_plant_id uuid, p_due_at timestamptz,
                                    p_source_message_id bigint, p_kind text default null)
  returns public.reminders
  language plpgsql security definer set search_path = '' as $$
declare
  v_card jsonb;
  v_kind text;
  v_row public.reminders;
begin
  perform 1 from public.plants where id = p_plant_id and owner_id = p_owner_id for update;
  if not found then
    raise exception 'plant_not_found' using errcode = 'P0002';
  end if;
  if p_due_at is null or p_due_at <= now() or p_due_at > now() + interval '48 hours' then
    raise exception 'invalid_remind_at' using errcode = '22023';
  end if;
  if p_source_message_id is not null then
    select payload into v_card from public.chat_messages
     where id = p_source_message_id and plant_id = p_plant_id and kind = 'care_prompt';
    if not found then
      raise exception 'invalid_source_message' using errcode = '22023';
    end if;
  end if;
  v_kind := coalesce(p_kind, v_card ->> 'care_kind', 'watered');
  if v_kind not in ('watered', 'misted', 'fertilised', 'repotted', 'moved') then
    raise exception 'invalid_kind' using errcode = '22023';
  end if;

  update public.reminders set cancelled_at = now()
   where plant_id = p_plant_id and kind = v_kind and sent_at is null and cancelled_at is null;
  insert into public.reminders (plant_id, kind, due_at, source_message_id)
  values (p_plant_id, v_kind, p_due_at, p_source_message_id)
  returning * into v_row;
  return v_row;
end $$;
revoke execute on function public.reminder_set(uuid, uuid, timestamptz, bigint, text) from public, anon, authenticated;
grant execute on function public.reminder_set(uuid, uuid, timestamptz, bigint, text) to service_role;

revoke all on public.care_events, public.agent_settings, public.reminders, public.insights, public.push_subscriptions,
  public.agent_state, public.care_log_requests from public, anon, authenticated;

grant select on public.care_events, public.agent_settings, public.reminders, public.insights, public.push_subscriptions
  to authenticated;
grant update (check_in_mode, quiet_start, quiet_end, notify_care, notify_morning, notify_weekly_insight,
              show_on_lock_screen) on public.agent_settings to authenticated;
grant insert (platform, token, keys) on public.push_subscriptions to authenticated;
grant update (keys, last_seen_at, disabled_at) on public.push_subscriptions to authenticated;
grant delete on public.push_subscriptions to authenticated;

grant select, insert, update, delete on public.care_events, public.agent_settings, public.reminders, public.insights,
  public.push_subscriptions, public.agent_state, public.care_log_requests to service_role;
grant usage, select on all sequences in schema public to service_role;

alter table public.care_events enable row level security;
alter table public.agent_settings enable row level security;
alter table public.reminders enable row level security;
alter table public.insights enable row level security;
alter table public.push_subscriptions enable row level security;
alter table public.agent_state enable row level security;
alter table public.care_log_requests enable row level security;

create policy care_events_read on public.care_events for select to authenticated
  using (plant_id in (select p.id from public.plants p where p.owner_id = (select auth.uid())));
create policy agent_settings_read on public.agent_settings for select to authenticated
  using (plant_id in (select p.id from public.plants p where p.owner_id = (select auth.uid())));
create policy agent_settings_update on public.agent_settings for update to authenticated
  using (plant_id in (select p.id from public.plants p where p.owner_id = (select auth.uid())))
  with check (plant_id in (select p.id from public.plants p where p.owner_id = (select auth.uid())));
create policy reminders_read on public.reminders for select to authenticated
  using (plant_id in (select p.id from public.plants p where p.owner_id = (select auth.uid())));
create policy insights_read on public.insights for select to authenticated
  using (plant_id in (select p.id from public.plants p where p.owner_id = (select auth.uid())));
create policy push_subscriptions_read on public.push_subscriptions for select to authenticated
  using (owner_id = (select auth.uid()));
create policy push_subscriptions_insert on public.push_subscriptions for insert to authenticated
  with check (owner_id = (select auth.uid()));
create policy push_subscriptions_update on public.push_subscriptions for update to authenticated
  using (owner_id = (select auth.uid())) with check (owner_id = (select auth.uid()));
create policy push_subscriptions_delete on public.push_subscriptions for delete to authenticated
  using (owner_id = (select auth.uid()));

alter publication supabase_realtime add table public.care_events, public.insights;

select cron.schedule('olvar-care-log-requests-purge', '40 3 * * *',
  $$delete from public.care_log_requests where created_at < now() - interval '7 days'$$);
