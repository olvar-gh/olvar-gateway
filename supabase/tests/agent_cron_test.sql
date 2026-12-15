begin;
create extension if not exists pgtap with schema extensions;
set local timezone = 'UTC';
select plan(43);

select has_extension('pg_net', 'pg_net is installed');
select results_eq($$select schedule, command, active from cron.job where jobname = 'olvar-agent-tick'$$,
                  $$values ('*/5 * * * *'::text, 'select agent_cron.agent_tick_dispatch()'::text, true)$$,
                  'olvar-agent-tick runs the dispatch every 5 minutes');
select ok((select p.prosecdef from pg_proc p where p.oid = 'agent_cron.agent_tick_dispatch()'::regprocedure),
          'the dispatch is security definer');
select ok((select 'search_path=""' = any (p.proconfig) from pg_proc p
           where p.oid = 'agent_cron.agent_tick_dispatch()'::regprocedure),
          'the dispatch pins an empty search_path');
select ok(not has_schema_privilege('authenticated', 'agent_cron', 'usage')
          and not has_schema_privilege('service_role', 'agent_cron', 'usage'),
          'the API roles cannot reach the agent_cron schema');
select ok(not has_function_privilege('anon', 'agent_cron.agent_tick_dispatch()', 'execute'),
          'anon cannot run the dispatch');
select ok(not has_function_privilege('authenticated', 'agent_cron.agent_tick_dispatch()', 'execute'),
          'authenticated cannot run the dispatch');
select ok(not has_function_privilege('service_role', 'agent_cron.agent_tick_dispatch()', 'execute'),
          'service_role cannot run the dispatch (only the cron owner reads the Vault entries)');

delete from vault.secrets where name in ('olvar_agent_tick_url', 'olvar_agent_tick_secret');
create temp table queued_before as select coalesce(max(id), 0) as id from net.http_request_queue;

select lives_ok($$select agent_cron.agent_tick_dispatch()$$, 'the job command runs without Vault entries');
select is(agent_cron.agent_tick_dispatch(), null, 'no entries: nothing is sent');

select vault.create_secret('http://127.0.0.1:9/functions/v1/agent-tick', 'olvar_agent_tick_url');
select is(agent_cron.agent_tick_dispatch(), null, 'only the URL: nothing is sent');

delete from vault.secrets where name = 'olvar_agent_tick_url';
select vault.create_secret('tick-secret-for-tests', 'olvar_agent_tick_secret');
select is(agent_cron.agent_tick_dispatch(), null, 'only the secret: nothing is sent');

select vault.create_secret('   ', 'olvar_agent_tick_url');
select is(agent_cron.agent_tick_dispatch(), null, 'a blank URL: nothing is sent');
select is((select count(*)::int from net.http_request_queue where id > (select id from queued_before)), 0,
          'no request was queued so far');

delete from vault.secrets where name = 'olvar_agent_tick_url';
select vault.create_secret(' http://127.0.0.1:9/functions/v1/agent-tick ', 'olvar_agent_tick_url');
create temp table dispatched as select agent_cron.agent_tick_dispatch() as request_id;
select isnt((select request_id from dispatched), null, 'both entries: a request id is returned');
select results_eq(
  $$select method::text, url, headers ->> 'x-agent-tick-secret', headers ->> 'Content-Type',
           convert_from(body, 'UTF8')::jsonb, timeout_milliseconds
    from net.http_request_queue where id = (select request_id from dispatched)$$,
  $$values ('POST'::text, 'http://127.0.0.1:9/functions/v1/agent-tick'::text, 'tick-secret-for-tests'::text,
            'application/json'::text, '{}'::jsonb, 120000)$$,
  'the queued request posts {} to the trimmed URL with the secret header');
select is((select count(*)::int from net.http_request_queue where id > (select id from queued_before)), 1,
          'exactly one request was queued');

insert into auth.users (instance_id, id, aud, role, email) values
  ('00000000-0000-0000-0000-000000000000', '51111111-1111-4111-8111-111111111111', 'authenticated', 'authenticated',
   'cron@test.local');
insert into public.plants (id, owner_id, profile_id, nickname) values
  ('c0000000-0000-4000-8000-000000000001', '51111111-1111-4111-8111-111111111111', 'spathiphyllum', 'Leased');

select has_column('public', 'agent_state', 'tick_lease_until', 'agent_state has tick_lease_until');
select ok(not has_function_privilege('authenticated', 'public.agent_tick_claim(uuid, integer)', 'execute'),
          'authenticated cannot claim a lease');
select ok(not has_function_privilege('anon', 'public.agent_tick_release(uuid)', 'execute'),
          'anon cannot release a lease');
select ok(has_function_privilege('service_role', 'public.agent_tick_claim(uuid, integer)', 'execute')
          and has_function_privilege('service_role', 'public.agent_tick_release(uuid)', 'execute'),
          'service_role claims and releases');

select is(public.agent_tick_claim('c0000000-0000-4000-8000-000000000001', 240), true,
          'the first claim takes the lease and creates the agent_state row');
select ok((select tick_lease_until > clock_timestamp() + interval '230 seconds' and held_needs = '{}'
           from public.agent_state where plant_id = 'c0000000-0000-4000-8000-000000000001'),
          'the lease runs for the requested seconds; the new row has the defaults');
select is(public.agent_tick_claim('c0000000-0000-4000-8000-000000000001', 240), false,
          'a second claim while the lease is held fails');
select lives_ok($$select public.agent_tick_release('c0000000-0000-4000-8000-000000000001')$$, 'release');
select is(public.agent_tick_claim('c0000000-0000-4000-8000-000000000001', 60), true, 'claim after release');

update public.agent_state set tick_lease_until = clock_timestamp() - interval '1 second', last_mood = 'thirsty',
  held_needs = '{thirsty}' where plant_id = 'c0000000-0000-4000-8000-000000000001';
select is(public.agent_tick_claim('c0000000-0000-4000-8000-000000000001', 60), true,
          'an expired lease can be taken over');
select results_eq($$select last_mood, held_needs from public.agent_state
                    where plant_id = 'c0000000-0000-4000-8000-000000000001'$$,
                  $$values ('thirsty'::text, '{thirsty}'::text[])$$,
                  'claiming keeps the agent memory');
select throws_ok($$select public.agent_tick_claim('c0000000-0000-4000-8000-000000000001', 0)$$, '22023',
                 'invalid_seconds', 'the lease length is checked');
select throws_ok($$select public.agent_tick_claim('c0000000-0000-4000-8000-0000000000ff', 60)$$, '23503', null,
                 'an unknown plant cannot be leased');

set local role service_role;
insert into public.reminders (plant_id, kind, due_at, cancelled_at) values
  ('c0000000-0000-4000-8000-000000000001', 'watered', now() - interval '5 minutes', now()),
  ('c0000000-0000-4000-8000-000000000001', 'misted', now() - interval '5 minutes', null);

create temp view due_cards as
select plant_id, 'plant'::text as role, 'care_prompt'::text as kind, 'reminder'::text as trigger, 'Time for care'::text as content,
       jsonb_build_object('care_kind',kind,'title','Care','body','Reminder','actions','[]'::jsonb,'reminder_id',id) as payload,
       'reminder:' || id as dedupe_key
from public.reminders where plant_id = 'c0000000-0000-4000-8000-000000000001';

select throws_ok($$insert into public.chat_messages (plant_id, role, kind, trigger, content, payload, dedupe_key)
                    select * from due_cards where payload->>'care_kind' = 'watered'$$,
                 'P0R01', 'reminder_not_pending', 'a cancelled reminder rejects its stale card');
select is_empty($$select id from public.chat_messages where plant_id = 'c0000000-0000-4000-8000-000000000001'$$,
                'the cancellation rolls back the insert');
insert into public.chat_messages (plant_id, role, kind, trigger, content, payload, dedupe_key)
select * from due_cards where payload->>'care_kind' = 'misted';
select ok((select r.sent_at = c.created_at and r.sent_message_id = c.id from public.reminders r
           join public.chat_messages c on c.dedupe_key = 'reminder:' || r.id
           where r.plant_id = 'c0000000-0000-4000-8000-000000000001' and r.kind = 'misted'),
          'a pending reminder and its card commit together');

insert into public.insights (plant_id, kind, title, body, period_start, period_end)
values ('c0000000-0000-4000-8000-000000000001', 'general', 'This week', 'My readings', current_date - 6, current_date);
insert into public.chat_messages (plant_id, role, trigger, content, payload, dedupe_key)
select plant_id, 'plant', 'insight', 'This week', jsonb_build_object('insight_id',id), 'insight:' || period_start
from public.insights where plant_id = 'c0000000-0000-4000-8000-000000000001';
select ok((select i.message_id = c.id from public.insights i
           join public.chat_messages c on i.id = (c.payload->>'insight_id')::bigint
           where i.plant_id = 'c0000000-0000-4000-8000-000000000001'),
          'an announcement links the original insight in the same transaction');

insert into public.chat_messages (plant_id, role, trigger, content, payload) values
  ('c0000000-0000-4000-8000-000000000001', 'plant', 'care_thanks', 'Thanks', '{"care_event_ids":[123,124]}');
select throws_ok($$insert into public.chat_messages (plant_id, role, trigger, content, payload) values
                   ('c0000000-0000-4000-8000-000000000001', 'plant', 'care_thanks', 'Thanks again',
                    '{"care_event_ids":[123,124]}')$$, '23505', null, 'care retries cannot insert a second thank-you');
reset role;

insert into public.plants (id, owner_id, profile_id, nickname, timezone) values
 ('c0000000-0000-4000-8000-000000000002','51111111-1111-4111-8111-111111111111','spathiphyllum','Long streak',
  'UTC');
insert into public.devices (id, owner_id, plant_id, status)
values ('long-streak','51111111-1111-4111-8111-111111111111','c0000000-0000-4000-8000-000000000002','online');
update public.plants set created_at = current_date-100 where id = 'c0000000-0000-4000-8000-000000000002';
insert into public.readings (device_id, recorded_at, received_at, boot_id, seq, uptime_ms, temperature_c)
select 'long-streak',current_date-i,current_date-i,'12345678',i,0,22 from generate_series(0,100) i;

select is(public.care_overview('c0000000-0000-4000-8000-000000000002')->>'streak_days', '101', '101 observed days');
select public.apply_retention();
select is((select count(*) from public.readings where device_id='long-streak'), 91::bigint,
          'ten observed days have lost their raw readings');
select public.apply_retention();
set local role authenticated;
set local request.jwt.claims = '{"sub":"51111111-1111-4111-8111-111111111111","role":"authenticated"}';
select is(public.care_overview('c0000000-0000-4000-8000-000000000002')->>'streak_days', '101',
          'repeat retention preserves every day of the owner streak exactly once');
select is(public.care_overview('c0000000-0000-4000-8000-000000000002')->>'streak_since', (current_date-100)::text,
          'retention does not advance the first day');
set local request.jwt.claims = '{"sub":"61111111-1111-4111-8111-111111111111","role":"authenticated"}';
select is_empty($$select * from agent_private.care_day_records where plant_id='c0000000-0000-4000-8000-000000000002'$$,
                'daily results are private to the plant owner');
reset role;

insert into public.readings (device_id, recorded_at, boot_id, seq, uptime_ms, temperature_c, clock_source)
values ('long-streak',current_date-90 + interval '1 minute','12345680',1,0,22,'backfilled');
select is(public.care_overview('c0000000-0000-4000-8000-000000000002')->>'streak_days', '101',
          'backfill just after the retention boundary cannot invalidate a sealed day');

insert into public.readings (device_id, recorded_at, boot_id, seq, uptime_ms, temperature_c, clock_source)
select 'long-streak',current_date-4 + interval '1 hour' + i * interval '1 minute','12345679',i,0,8,'backfilled'
from generate_series(0,721) i;
select is(public.care_overview('c0000000-0000-4000-8000-000000000002')->>'streak_days', '101',
          'a late episode cannot invalidate a saved day');
select public.apply_retention();
select is(public.care_overview('c0000000-0000-4000-8000-000000000002')->>'streak_since', (current_date-100)::text,
          'retention preserves the original streak after backfill');

select * from finish();
rollback;
