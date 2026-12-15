begin;
create extension if not exists pgtap with schema extensions;
set local timezone = 'UTC';
select plan(123);

insert into auth.users (instance_id, id, aud, role, email) values
  ('00000000-0000-0000-0000-000000000000', '11111111-1111-4111-8111-111111111111', 'authenticated', 'authenticated', 'a@test.local'),
  ('00000000-0000-0000-0000-000000000000', '22222222-2222-4222-8222-222222222222', 'authenticated', 'authenticated', 'b@test.local');

delete from public.chat_messages where role = 'event' or kind <> 'text' or (role = 'plant' and reply_to is null);
select cron.unschedule('olvar-care-log-requests-purge');
alter publication supabase_realtime drop table public.care_events, public.insights;
drop trigger plants_create_agent_settings on public.plants;
drop view public.chat_unread_v;
drop table public.care_log_requests, public.agent_state, public.push_subscriptions, public.insights, public.reminders,
  public.agent_settings, public.care_events cascade;
drop function public.mark_chat_read(uuid, bigint), public.unregister_push(text),
  public.care_event_label(text[], timestamptz, text),
  public.care_log_apply(uuid, uuid, text[], timestamptz, text, text, bigint, text),
  public.create_agent_settings(), public.agent_settings_touch();
drop trigger chat_messages_link_announcement on public.chat_messages;
drop trigger chat_messages_defaults on public.chat_messages;
drop function public.chat_messages_defaults();
drop index public.chat_messages_plant_id_idx;
alter table public.plants drop column chat_last_read_id;
alter table public.chat_messages drop column kind, drop column payload, drop column trigger, drop column dedupe_key;
alter table public.chat_messages drop constraint chat_messages_role_check,
  add constraint chat_messages_role_check check (role in ('user', 'plant')),
  add constraint chat_messages_check check ((role = 'plant') = (reply_to is not null));

insert into public.plants (id, owner_id, profile_id, nickname) values
  ('a0000000-0000-4000-8000-000000000001', '11111111-1111-4111-8111-111111111111', 'spathiphyllum', 'Sparks'),
  ('a0000000-0000-4000-8000-000000000002', '11111111-1111-4111-8111-111111111111', 'spathiphyllum', 'Quiet'),
  ('a0000000-0000-4000-8000-000000000009', '22222222-2222-4222-8222-222222222222', 'spathiphyllum', 'B plant');
with q as (
  insert into public.chat_messages (plant_id, role, content, created_at)
  values ('a0000000-0000-4000-8000-000000000001', 'user', 'How are you?', now() - interval '2 days') returning id)
insert into public.chat_messages (plant_id, role, content, reply_to, based_on_reading_at, model, created_at)
select 'a0000000-0000-4000-8000-000000000001', 'plant', 'Feeling great!', q.id, now() - interval '2 days',
       'claude-sonnet-5-5', now() - interval '2 days' from q;
insert into public.chat_messages (plant_id, role, content, created_at)
  values ('a0000000-0000-4000-8000-000000000001', 'user', 'Unanswered (failed request)', now() - interval '1 day');

select lives_ok($$
  do $do$
  declare s text;
  begin
    for s in select unnest(statements) from supabase_migrations.schema_migrations where version = '20261214000100'
    loop
      execute s;
    end loop;
  end $do$ $$, 'the agent core migration applies on a database holding v0.1.0 rows');
select results_eq(
  $$select role, kind, payload, trigger from public.chat_messages
    where plant_id = 'a0000000-0000-4000-8000-000000000001' order by id$$,
  $$values ('user'::text, 'text'::text, '{}'::jsonb, null::text), ('plant', 'text', '{}', 'reply'),
           ('user', 'text', '{}', null)$$,
  'v0.1.0 rows are backfilled: kind text, empty payload, plant rows trigger reply, user rows no trigger');
select is((select content from public.chat_messages where role = 'plant' and plant_id = 'a0000000-0000-4000-8000-000000000001'),
          'Feeling great!', 'chat history stays readable');
select is((select chat_last_read_id from public.plants where id = 'a0000000-0000-4000-8000-000000000001'),
          (select max(id) from public.chat_messages where plant_id = 'a0000000-0000-4000-8000-000000000001'),
          'existing history counts as read');
select is((select chat_last_read_id from public.plants where id = 'a0000000-0000-4000-8000-000000000002'), null::bigint,
          'a plant without messages has no read marker');
select is((select count(*)::int from public.agent_settings
           where plant_id in ('a0000000-0000-4000-8000-000000000001', 'a0000000-0000-4000-8000-000000000002',
                              'a0000000-0000-4000-8000-000000000009')),
          3, 'every existing plant gets an agent_settings row');
select is((select count(*)::int from public.plants p where not exists
             (select 1 from public.agent_settings s where s.plant_id = p.id)), 0, 'no plant is left without settings');

select columns_are('public', 'chat_messages', array['id', 'plant_id', 'role', 'content', 'created_at',
  'based_on_reading_at', 'reply_to', 'model', 'tokens_in', 'tokens_out', 'error', 'kind', 'payload', 'trigger',
  'dedupe_key'], 'chat_messages has the v0.1.0 columns plus kind, payload, trigger, dedupe_key');
select columns_are('public', 'care_events', array['id', 'plant_id', 'kind', 'note', 'occurred_at', 'source',
  'source_message_id', 'created_at'], 'care_events columns match the contract');
select columns_are('public', 'agent_settings', array['plant_id', 'check_in_mode', 'quiet_start', 'quiet_end',
  'notify_care', 'notify_morning', 'notify_weekly_insight', 'show_on_lock_screen', 'updated_at'],
  'agent_settings columns match the contract');
select columns_are('public', 'reminders', array['id', 'plant_id', 'kind', 'due_at', 'source_message_id', 'created_at',
  'sent_at', 'sent_message_id', 'cancelled_at'], 'reminders columns match the contract');
select columns_are('public', 'insights', array['id', 'plant_id', 'kind', 'title', 'body', 'period_start', 'period_end',
  'message_id', 'created_at', 'read_at'], 'insights columns match the contract');
select columns_are('public', 'push_subscriptions', array['id', 'owner_id', 'platform', 'token', 'keys', 'created_at',
  'last_seen_at', 'disabled_at'], 'push_subscriptions columns match the contract');
select has_column('public', 'plants', 'chat_last_read_id', 'plants has chat_last_read_id');
select ok((select bool_and(relrowsecurity) from pg_class
           where oid in ('public.care_events'::regclass, 'public.agent_settings'::regclass, 'public.reminders'::regclass,
                         'public.insights'::regclass, 'public.push_subscriptions'::regclass,
                         'public.agent_state'::regclass, 'public.care_log_requests'::regclass)),
          'RLS is enabled on every new table');
select ok((select 'security_invoker=true' = any (reloptions) from pg_class where oid = 'public.chat_unread_v'::regclass),
          'chat_unread_v is security_invoker');
select is((select array_agg(tablename::text order by tablename) from pg_publication_tables
           where pubname = 'supabase_realtime' and schemaname = 'public'
             and tablename in ('chat_messages', 'care_events', 'insights')),
          array['care_events', 'chat_messages', 'insights'], 'chat_messages, care_events and insights are published');
select ok(exists (select 1 from cron.job where jobname = 'olvar-care-log-requests-purge'),
          'the idempotency purge job is scheduled');

select ok(not has_table_privilege('authenticated', 'public.care_events', 'insert'), 'authenticated cannot insert care_events');
select ok(not has_table_privilege('authenticated', 'public.reminders', 'insert'), 'authenticated cannot insert reminders');
select ok(not has_table_privilege('authenticated', 'public.insights', 'update'), 'authenticated cannot update insights');
select ok(not has_table_privilege('authenticated', 'public.agent_settings', 'insert'), 'authenticated cannot insert settings');
select ok(not has_table_privilege('authenticated', 'public.agent_state', 'select'), 'authenticated cannot read agent_state');
select ok(not has_table_privilege('authenticated', 'public.care_log_requests', 'select'),
          'authenticated cannot read care_log_requests');
select ok(not has_table_privilege('authenticated', 'public.chat_messages', 'update'), 'authenticated cannot update chat rows');
select ok(not has_column_privilege('authenticated', 'public.agent_settings', 'plant_id', 'update'),
          'authenticated cannot move settings to another plant');
select ok(not has_column_privilege('authenticated', 'public.plants', 'chat_last_read_id', 'update'),
          'authenticated cannot write the read marker directly');
select ok(not has_column_privilege('authenticated', 'public.push_subscriptions', 'owner_id', 'insert'),
          'authenticated cannot choose the owner of a push subscription');
select ok(not has_table_privilege('anon', 'public.care_events', 'select'), 'anon cannot read care_events');
select ok(not has_table_privilege('anon', 'public.chat_unread_v', 'select'), 'anon cannot read chat_unread_v');
select ok(not has_function_privilege('authenticated',
            'public.care_log_apply(uuid, uuid, text[], timestamptz, text, text, bigint, text)', 'execute'),
          'authenticated cannot execute care_log_apply');
select ok(not has_function_privilege('authenticated', 'public.reminder_set(uuid, uuid, timestamptz, bigint, text)', 'execute'),
          'authenticated cannot execute reminder_set');
select ok(has_function_privilege('service_role',
            'public.care_log_apply(uuid, uuid, text[], timestamptz, text, text, bigint, text)', 'execute'),
          'service_role can execute care_log_apply');
select ok(not has_function_privilege('anon', 'public.mark_chat_read(uuid, bigint)', 'execute'),
          'anon cannot execute mark_chat_read');
select ok(has_function_privilege('authenticated', 'public.mark_chat_read(uuid, bigint)', 'execute')
          and has_function_privilege('authenticated', 'public.mark_insight_read(bigint)', 'execute')
          and has_function_privilege('authenticated', 'public.register_push(text, text, jsonb)', 'execute')
          and has_function_privilege('authenticated', 'public.unregister_push(text)', 'execute'),
          'authenticated can execute the four client RPCs');
select ok(not has_function_privilege('anon', 'public.register_push(text, text, jsonb)', 'execute'),
          'anon cannot register push');

with q as (
  insert into public.chat_messages (plant_id, role, content)
  values ('a0000000-0000-4000-8000-000000000001', 'user', 'Thirsty?') returning id),
r as (
  insert into public.chat_messages (plant_id, role, content, reply_to)
  select 'a0000000-0000-4000-8000-000000000001', 'plant', 'A little.', q.id from q returning kind, trigger)
select is((select kind || ':' || trigger from r), 'text:reply', 'a v0.1.0 style reply gets kind text and trigger reply');

select lives_ok($$insert into public.chat_messages (plant_id, role, kind, trigger, content, dedupe_key)
                  values ('a0000000-0000-4000-8000-000000000001', 'plant', 'text', 'welcome', 'Hi, I am Sparks!', 'welcome')$$,
                'a proactive plant message needs no reply_to');
select throws_ok($$insert into public.chat_messages (plant_id, role, kind, trigger, content, dedupe_key)
                   values ('a0000000-0000-4000-8000-000000000001', 'plant', 'text', 'welcome', 'Hi again', 'welcome')$$,
                 '23505', null, 'dedupe_key is unique per plant');
select lives_ok($$insert into public.chat_messages (plant_id, role, kind, trigger, content, dedupe_key)
                  values ('a0000000-0000-4000-8000-000000000002', 'plant', 'text', 'welcome', 'Hi!', 'welcome')$$,
                'the same dedupe_key is fine for another plant');
select throws_ok($$insert into public.chat_messages (plant_id, role, content)
                   values ('a0000000-0000-4000-8000-000000000001', 'plant', 'orphan')$$,
                 '23514', null, 'a plant row needs a trigger');
select throws_ok($$insert into public.chat_messages (plant_id, role, trigger, content)
                   values ('a0000000-0000-4000-8000-000000000001', 'plant', 'reply', 'orphan reply')$$,
                 '23514', null, 'a reply needs reply_to');
select throws_ok($$insert into public.chat_messages (plant_id, role, trigger, content, reply_to)
                   select 'a0000000-0000-4000-8000-000000000001', 'plant', 'check_in', 'x', min(id)
                   from public.chat_messages where role = 'user' and plant_id = 'a0000000-0000-4000-8000-000000000001'$$,
                 '23514', null, 'a proactive message cannot have reply_to');
select throws_ok($$insert into public.chat_messages (plant_id, role, trigger, content)
                   values ('a0000000-0000-4000-8000-000000000001', 'plant', 'gossip', 'x')$$,
                 '23514', null, 'unknown triggers are rejected');
select throws_ok($$insert into public.chat_messages (plant_id, role, kind, trigger, content)
                   values ('a0000000-0000-4000-8000-000000000001', 'user', 'text', 'reply', 'x')$$,
                 '23514', null, 'user rows have no trigger');
select throws_ok($$insert into public.chat_messages (plant_id, role, kind, content, payload)
                   values ('a0000000-0000-4000-8000-000000000001', 'user', 'care_prompt', 'x',
                           '{"care_kind":"watered","title":"t","body":"b","actions":[]}')$$,
                 '23514', null, 'user rows cannot be care_prompt cards');
select throws_ok($$insert into public.chat_messages (plant_id, role, kind, trigger, content, payload)
                   values ('a0000000-0000-4000-8000-000000000001', 'plant', 'care_prompt', 'mood_change', 'x',
                           '{"care_kind":"watered","title":"Water me today?"}')$$,
                 '23514', null, 'a care_prompt payload needs body and actions');
select lives_ok($$insert into public.chat_messages (plant_id, role, kind, trigger, content, payload)
                  values ('a0000000-0000-4000-8000-000000000001', 'plant', 'care_prompt', 'mood_change',
                          'I am a little thirsty.',
                          '{"care_kind":"watered","title":"Water me today?","body":"About one glass.",
                            "actions":[{"id":"log_care","label":"I watered you"},
                                       {"id":"remind","label":"Remind me at 18:00","remind_at":"2026-12-08T09:00:00Z"}]}')$$,
                'a complete care_prompt card is accepted');
select throws_ok($$insert into public.chat_messages (plant_id, role, kind, content, payload)
                   values ('a0000000-0000-4000-8000-000000000001', 'event', 'event', 'Watered, 18:05', '{"label":"Watered, 18:05"}')$$,
                 '23514', null, 'an event payload needs kinds and occurred_at');
select throws_ok($$insert into public.chat_messages (plant_id, role, kind, trigger, content, payload)
                   values ('a0000000-0000-4000-8000-000000000001', 'event', 'event', 'reply', 'Watered, 18:05',
                           '{"label":"Watered, 18:05","kinds":["watered"],"occurred_at":"2026-12-08T09:05:00Z"}')$$,
                 '23514', null, 'event rows have no trigger');
select throws_ok($$insert into public.chat_messages (plant_id, role, kind, content)
                   values ('a0000000-0000-4000-8000-000000000001', 'event', 'text', 'x')$$,
                 '23514', null, 'event rows have kind event');
select throws_ok($$insert into public.chat_messages (plant_id, role, kind, trigger, content, payload)
                   values ('a0000000-0000-4000-8000-000000000001', 'plant', 'text', 'check_in', 'x', '[]')$$,
                 '23514', null, 'payload is a JSON object');
select throws_ok($$insert into public.chat_messages (plant_id, role, kind, content)
                   values ('a0000000-0000-4000-8000-000000000001', 'system', 'text', 'x')$$,
                 '23514', null, 'unknown roles are rejected');

select throws_ok($$insert into public.care_events (plant_id, kind, occurred_at, source)
                   values ('a0000000-0000-4000-8000-000000000001', 'pruned', now(), 'chat')$$,
                 '23514', null, 'unknown care kinds are rejected');
select throws_ok($$insert into public.care_events (plant_id, kind, occurred_at, source, note)
                   values ('a0000000-0000-4000-8000-000000000001', 'watered', now(), 'chat', repeat('x', 201))$$,
                 '23514', null, 'notes are at most 200 characters');
select throws_ok($$insert into public.care_events (plant_id, kind, occurred_at, source)
                   values ('a0000000-0000-4000-8000-000000000001', 'watered', now(), 'sms')$$,
                 '23514', null, 'unknown sources are rejected');

insert into public.plants (id, owner_id, profile_id, nickname)
  values ('a0000000-0000-4000-8000-000000000003', '11111111-1111-4111-8111-111111111111', 'spathiphyllum', 'New');
select results_eq(
  $$select check_in_mode, quiet_start, quiet_end, notify_care, notify_morning, notify_weekly_insight, show_on_lock_screen
    from public.agent_settings where plant_id = 'a0000000-0000-4000-8000-000000000003'$$,
  $$values ('morning_evening'::text, '22:00'::time, '07:00'::time, true, true, true, true)$$,
  'a new plant gets default settings from the trigger');
select throws_ok($$update public.agent_settings set check_in_mode = 'hourly'
                   where plant_id = 'a0000000-0000-4000-8000-000000000003'$$,
                 '23514', null, 'unknown check-in modes are rejected');
select throws_ok($$update public.agent_settings set quiet_start = '22:00:30'
                   where plant_id = 'a0000000-0000-4000-8000-000000000003'$$,
                 '23514', null, 'quiet hours are whole minutes');
update public.agent_settings set updated_at = '2020-01-01' where plant_id = 'a0000000-0000-4000-8000-000000000003';
update public.agent_settings set quiet_end = '08:00' where plant_id = 'a0000000-0000-4000-8000-000000000003';
select ok((select updated_at > '2020-01-02' from public.agent_settings where plant_id = 'a0000000-0000-4000-8000-000000000003'),
          'updated_at is refreshed on update');

insert into public.reminders (plant_id, kind, due_at) values ('a0000000-0000-4000-8000-000000000001', 'watered', now() + interval '1 hour');
select throws_ok($$insert into public.reminders (plant_id, kind, due_at)
                   values ('a0000000-0000-4000-8000-000000000001', 'watered', now() + interval '2 hours')$$,
                 '23505', null, 'one pending reminder per plant and kind');
select lives_ok($$insert into public.reminders (plant_id, kind, due_at)
                  values ('a0000000-0000-4000-8000-000000000001', 'misted', now() + interval '2 hours')$$,
                'another kind can have its own pending reminder');
select throws_ok($$update public.reminders set sent_at = now(), cancelled_at = now()
                   where plant_id = 'a0000000-0000-4000-8000-000000000001' and kind = 'misted'$$,
                 '23514', null, 'a reminder is either sent or cancelled');
delete from public.reminders where plant_id = 'a0000000-0000-4000-8000-000000000001';

insert into public.insights (plant_id, kind, title, body, period_start, period_end)
values ('a0000000-0000-4000-8000-000000000001', 'soil_drying', 'I dry faster on bright days',
        'My soil dried about twice as fast on Thursday and Friday.', '2026-12-01', '2026-12-07'),
       ('a0000000-0000-4000-8000-000000000009', 'light', 'Short days', 'Winter light is low.', '2026-12-01', '2026-12-07');
select throws_ok($$insert into public.insights (plant_id, kind, title, body, period_start, period_end)
                   values ('a0000000-0000-4000-8000-000000000001', 'light', 'Again', 'Again', '2026-12-01', '2026-12-07')$$,
                 '23505', null, 'one insight per plant and period');
select throws_ok($$insert into public.insights (plant_id, kind, title, body, period_start, period_end)
                   values ('a0000000-0000-4000-8000-000000000001', 'light', 'Backwards', 'x', '2026-12-08', '2026-12-01')$$,
                 '23514', null, 'period_end is not before period_start');

select throws_ok($$insert into public.push_subscriptions (owner_id, platform, token)
                   values ('11111111-1111-4111-8111-111111111111', 'ios', 'not-hex')$$,
                 '23514', null, 'an iOS token is a hex device token');
select throws_ok($$insert into public.push_subscriptions (owner_id, platform, token, keys)
                   values ('11111111-1111-4111-8111-111111111111', 'web', 'https://push.example/abc', '{"p256dh":"k"}')$$,
                 '23514', null, 'a web subscription needs p256dh and auth keys');
select throws_ok($$insert into public.push_subscriptions (owner_id, platform, token, keys)
                   values ('11111111-1111-4111-8111-111111111111', 'web', 'http://push.example/abc',
                           '{"p256dh":"k","auth":"a"}')$$,
                 '23514', null, 'a web endpoint is https');

create function pg_temp.apply_error(p_sql text) returns text language plpgsql as $$
declare v_state text; v_msg text;
begin
  execute p_sql;
  return 'ok';
exception when others then
  get stacked diagnostics v_state = returned_sqlstate, v_msg = message_text;
  return v_state || ':' || v_msg;
end $$;

set local role service_role;
create temp table card as
  select id from public.chat_messages where kind = 'care_prompt' and plant_id = 'a0000000-0000-4000-8000-000000000001';
select public.reminder_set('11111111-1111-4111-8111-111111111111', 'a0000000-0000-4000-8000-000000000001',
                           now() + interval '3 hours', (select id from card));
select is((select kind from public.reminders where plant_id = 'a0000000-0000-4000-8000-000000000001'
           and sent_at is null and cancelled_at is null), 'watered', 'reminder_set takes the kind from the card');
select public.reminder_set('11111111-1111-4111-8111-111111111111', 'a0000000-0000-4000-8000-000000000001',
                           now() + interval '5 hours', (select id from card));
select is((select count(*)::int || ':' || count(*) filter (where cancelled_at is null)
           from public.reminders where plant_id = 'a0000000-0000-4000-8000-000000000001'), '2:1',
          'a second reminder replaces the pending one');
select is(pg_temp.apply_error(format($$select public.reminder_set(%L, %L, now() + interval '49 hours', null)$$,
            '11111111-1111-4111-8111-111111111111', 'a0000000-0000-4000-8000-000000000001')),
          '22023:invalid_remind_at', 'remind_at more than 48 hours ahead is rejected');
select is(pg_temp.apply_error(format($$select public.reminder_set(%L, %L, now() - interval '1 minute', null)$$,
            '11111111-1111-4111-8111-111111111111', 'a0000000-0000-4000-8000-000000000001')),
          '22023:invalid_remind_at', 'remind_at in the past is rejected');
select is(pg_temp.apply_error(format($$select public.reminder_set(%L, %L, now() + interval '1 hour', null)$$,
            '22222222-2222-4222-8222-222222222222', 'a0000000-0000-4000-8000-000000000001')),
          'P0002:plant_not_found', 'reminder_set checks ownership');

create temp table logged as
  select public.care_log_apply('11111111-1111-4111-8111-111111111111', 'a0000000-0000-4000-8000-000000000001',
                               array['moved', 'watered'], now() - interval '10 minutes', 'By the window', null,
                               (select id from card), 'idem-key-0001') as r;
select is((select jsonb_path_query_array(r, '$.events[*].kind') from logged), '["watered", "moved"]'::jsonb,
          'one care event per kind, in canonical order');
select is((select jsonb_path_query_array(r, '$.messages[*].kind') from logged), '["event", "care_logged"]'::jsonb,
          'an event row and a care_logged card are written for a card answer');
select is((select r #>> '{messages,0,content}' from logged),
          'Watered and moved, ' || to_char(now() - interval '10 minutes', 'HH24:MI'),
          'the event row reads like "Watered and moved, HH:MM" in the plant timezone');
select is((select r #>> '{events,0,source}' from logged), 'chat', 'source defaults to chat for a card answer');
select is((select count(*)::int from public.reminders where plant_id = 'a0000000-0000-4000-8000-000000000001'
           and kind = 'watered' and sent_at is null and cancelled_at is null), 0,
          'logging watered cancels the pending watering reminder');
select is((select r -> 'replayed' from (select public.care_log_apply('11111111-1111-4111-8111-111111111111',
             'a0000000-0000-4000-8000-000000000001', array['misted'], null, null, null, null, 'idem-key-0001') as r) x),
          'true'::jsonb, 'a retry with the same idempotency key replays');
select is((select count(*)::int from public.care_events where plant_id = 'a0000000-0000-4000-8000-000000000001'), 2,
          'a replay writes nothing new');
select is((select public.care_log_apply('11111111-1111-4111-8111-111111111111', 'a0000000-0000-4000-8000-000000000001',
             array['misted'], null, null, null, null, 'idem-key-0001') -> 'events')
          , (select r -> 'events' from logged), 'a replay returns the first result');
select is((select jsonb_path_query_array(public.care_log_apply('11111111-1111-4111-8111-111111111111',
             'a0000000-0000-4000-8000-000000000001', array['fertilised'], null, null, null, null, null), '$.messages[*].kind')),
          '["event"]'::jsonb, 'a quick action writes only the event row');
select is((select source from public.care_events where kind = 'fertilised' and plant_id = 'a0000000-0000-4000-8000-000000000001'),
          'quick_action', 'source defaults to quick_action without a card');
select is(pg_temp.apply_error(format($$select public.care_log_apply(%L, %L, array['watered', 'watered'])$$,
            '11111111-1111-4111-8111-111111111111', 'a0000000-0000-4000-8000-000000000001')),
          '22023:invalid_kinds', 'duplicate kinds are rejected');
select is(pg_temp.apply_error(format($$select public.care_log_apply(%L, %L, array[]::text[])$$,
            '11111111-1111-4111-8111-111111111111', 'a0000000-0000-4000-8000-000000000001')),
          '22023:invalid_kinds', 'at least one kind is required');
select is(pg_temp.apply_error(format($$select public.care_log_apply(%L, %L, array['pruned'])$$,
            '11111111-1111-4111-8111-111111111111', 'a0000000-0000-4000-8000-000000000001')),
          '22023:invalid_kinds', 'unknown kinds are rejected');
select is(pg_temp.apply_error(format($$select public.care_log_apply(%L, %L, array['watered'], now() + interval '5 minutes')$$,
            '11111111-1111-4111-8111-111111111111', 'a0000000-0000-4000-8000-000000000001')),
          '22023:invalid_occurred_at', 'occurred_at in the future is rejected');
select is(pg_temp.apply_error(format($$select public.care_log_apply(%L, %L, array['watered'], now() - interval '8 days')$$,
            '11111111-1111-4111-8111-111111111111', 'a0000000-0000-4000-8000-000000000001')),
          '22023:invalid_occurred_at', 'occurred_at more than 7 days back is rejected');
select is(pg_temp.apply_error(format($$select public.care_log_apply(%L, %L, array['watered'], null, %L)$$,
            '11111111-1111-4111-8111-111111111111', 'a0000000-0000-4000-8000-000000000001', repeat('x', 201))),
          '22023:invalid_note', 'notes over 200 characters are rejected');
select is(pg_temp.apply_error(format($$select public.care_log_apply(%L, %L, array['watered'], null, null, null, %s)$$,
            '11111111-1111-4111-8111-111111111111', 'a0000000-0000-4000-8000-000000000001',
            (select min(id) from public.chat_messages where plant_id = 'a0000000-0000-4000-8000-000000000001'))),
          '22023:invalid_source_message', 'source_message_id must be a care_prompt of the plant');
select is(pg_temp.apply_error(format($$select public.care_log_apply(%L, %L, array['watered'])$$,
            '22222222-2222-4222-8222-222222222222', 'a0000000-0000-4000-8000-000000000001')),
          'P0002:plant_not_found', 'care_log_apply checks ownership');
reset role;

insert into public.chat_messages (plant_id, role, content, created_at)
select 'a0000000-0000-4000-8000-000000000002', 'user', 'm' || g, now() - interval '4 minutes' + g * interval '10 seconds'
from generate_series(0, 8) g;
insert into public.chat_messages (plant_id, role, kind, content, payload, created_at)
select 'a0000000-0000-4000-8000-000000000002', 'user', 'care_logged', 'Logged: watered',
       '{"kinds":["watered"],"occurred_at":"2026-12-08T09:05:00Z","event_ids":[]}', now() - interval '1 minute'
from generate_series(1, 5);
select lives_ok($$select public.chat_admit('11111111-1111-4111-8111-111111111111',
                  'a0000000-0000-4000-8000-000000000002', 'tenth')$$,
                'care_logged cards do not count against the 10 per 5 min chat limit');
select throws_ok($$select public.chat_admit('11111111-1111-4111-8111-111111111111',
                   'a0000000-0000-4000-8000-000000000002', 'eleventh')$$,
                 'P0429', 'rate_limited', 'typed messages are still limited to 10 per 5 min');

set local role authenticated;
select set_config('request.jwt.claims', '{"sub":"11111111-1111-4111-8111-111111111111","role":"authenticated"}', true);
select is((select count(*)::int from public.care_events), 3, 'owner A sees their care events');
select is((select count(*)::int from public.agent_settings), 3, 'owner A sees the settings of their three plants');
select is((select count(*)::int from public.insights), 1, 'owner A sees only their insight');
select is((select count(*)::int from public.reminders), 2, 'owner A sees their reminders');
update public.agent_settings set check_in_mode = 'three_daily', quiet_start = '23:30', quiet_end = '06:30'
 where plant_id = 'a0000000-0000-4000-8000-000000000001';
select is((select check_in_mode || ' ' || quiet_start || '-' || quiet_end from public.agent_settings
           where plant_id = 'a0000000-0000-4000-8000-000000000001'), 'three_daily 23:30:00-06:30:00',
          'owner A updates their settings');
update public.agent_settings set check_in_mode = 'changes_only' where plant_id = 'a0000000-0000-4000-8000-000000000009';
select throws_ok($$insert into public.care_events (plant_id, kind, occurred_at, source)
                   values ('a0000000-0000-4000-8000-000000000001', 'watered', now(), 'chat')$$,
                 '42501', null, 'owner A cannot insert care events directly');
select throws_ok($$update public.insights set read_at = now()$$, '42501', null, 'owner A cannot update insights directly');
select throws_ok($$insert into public.reminders (plant_id, kind, due_at)
                   values ('a0000000-0000-4000-8000-000000000001', 'watered', now() + interval '1 hour')$$,
                 '42501', null, 'owner A cannot insert reminders directly');
select throws_ok($$update public.plants set chat_last_read_id = 1 where id = 'a0000000-0000-4000-8000-000000000001'$$,
                 '42501', null, 'owner A cannot write the read marker directly');

select ok((select read_at is not null from public.mark_insight_read((select id from public.insights limit 1))),
          'mark_insight_read sets read_at');
select throws_ok(format('select public.mark_insight_read(%s)',
                        (select id from public.insights where plant_id = 'a0000000-0000-4000-8000-000000000001')::bigint + 1),
                 'P0002', 'insight_not_found', 'owner A cannot mark another user''s insight');

create temp table ids as
  select id, row_number() over (order by id) as n from public.chat_messages
  where plant_id = 'a0000000-0000-4000-8000-000000000001';
select is(public.mark_chat_read('a0000000-0000-4000-8000-000000000001', (select max(id) from ids)),
          (select max(id) from ids), 'mark_chat_read moves the marker forward');
select is(public.mark_chat_read('a0000000-0000-4000-8000-000000000001', (select min(id) from ids)),
          (select max(id) from ids), 'mark_chat_read never moves the marker back');
select is((select unread_count from public.chat_unread_v where plant_id = 'a0000000-0000-4000-8000-000000000001'), 0,
          'nothing is unread after reading the latest message');
select throws_ok(format('select public.mark_chat_read(%L, %s)', 'a0000000-0000-4000-8000-000000000001',
                        (select min(id) from public.chat_messages where plant_id = 'a0000000-0000-4000-8000-000000000002')),
                 '22023', 'message_not_found', 'a message of another plant cannot be marked');
select throws_ok(format('select public.mark_chat_read(%L, %s)', 'a0000000-0000-4000-8000-000000000009',
                        (select max(id) from ids)),
                 'P0002', 'plant_not_found', 'another user''s plant cannot be marked');

select is((select platform || ':' || owner_id from public.register_push('ios', repeat('AB', 32))),
          'ios:11111111-1111-4111-8111-111111111111', 'register_push stores an iOS token for the caller');
select is((select token from public.push_subscriptions where platform = 'ios'), repeat('ab', 32),
          'iOS tokens are stored in lowercase');
select lives_ok($$insert into public.push_subscriptions (platform, token, keys)
                  values ('web', 'https://push.example/a', '{"p256dh":"k","auth":"a"}')$$,
                'owner A inserts their own web subscription; owner_id defaults to the caller');
select throws_ok($$select public.register_push('web', 'https://push.example/x', '{}')$$,
                 '22023', 'invalid_subscription', 'register_push rejects a subscription without keys');
select set_config('request.jwt.claims', '{"sub":"22222222-2222-4222-8222-222222222222","role":"authenticated"}', true);
select is((select count(*)::int from public.care_events), 0, 'user B sees none of A''s care events');
select is((select count(*)::int from public.push_subscriptions), 0, 'user B sees none of A''s push subscriptions');
select is((select count(*)::int from public.agent_settings), 1, 'user B sees only their own settings');
select is((select count(*)::int from public.chat_unread_v), 1, 'user B sees only their own unread row');
select ok(not public.unregister_push('https://push.example/a'), 'user B cannot unregister A''s subscription');
select is((select owner_id from public.register_push('ios', repeat('ab', 32))), '22222222-2222-4222-8222-222222222222'::uuid,
          'registering a token from another account moves it to the caller');
select set_config('request.jwt.claims', '{"sub":"11111111-1111-4111-8111-111111111111","role":"authenticated"}', true);
select is((select count(*)::int from public.push_subscriptions), 1, 'A keeps only the web subscription');
select ok(public.unregister_push('https://push.example/a'), 'owner A unregisters their web subscription');
reset role;
select is((select check_in_mode from public.agent_settings where plant_id = 'a0000000-0000-4000-8000-000000000009'),
          'morning_evening', 'owner A''s update did not touch B''s settings');

set local role anon;
select throws_ok('select 1 from public.agent_settings', '42501', null, 'anon cannot read settings');
reset role;

select * from finish();
rollback;
