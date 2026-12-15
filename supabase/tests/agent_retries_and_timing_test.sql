begin;
create extension if not exists pgtap with schema extensions;
set local timezone = 'UTC';
select plan(28);

insert into auth.users (id, email) values ('44444444-4444-4444-8444-444444444444', 'timing@test.local');
insert into public.plants (id, owner_id, profile_id, nickname, timezone) values
 ('dddddddd-0000-4000-8000-000000000001','44444444-4444-4444-8444-444444444444','spathiphyllum','first','UTC'),
 ('dddddddd-0000-4000-8000-000000000002','44444444-4444-4444-8444-444444444444','spathiphyllum','second','America/Havana');
insert into public.devices (id, owner_id, plant_id, status, soil_dry_raw, soil_wet_raw)
select 'timing-' || nickname, owner_id, id, 'online', 3000, 1000 from public.plants
 where owner_id = '44444444-4444-4444-8444-444444444444';
update public.plants set created_at = current_date-3 where owner_id = '44444444-4444-4444-8444-444444444444';

select ok(not has_function_privilege('authenticated', 'public.reminder_set(uuid,uuid,timestamptz,bigint,text,text)', 'execute')
          and not has_function_privilege('anon', 'public.reminder_set(uuid,uuid,timestamptz,bigint,text,text)', 'execute'),
          'clients cannot set reminders directly');
select ok(not has_table_privilege('authenticated', 'agent_private.reminder_requests', 'select')
          and not has_table_privilege('service_role', 'agent_private.reminder_requests', 'insert'),
          'request keys stay private');
select ok(not has_function_privilege('authenticated', 'public.agent_quiet_at(uuid,timestamptz)', 'execute'),
          'clients cannot query the tick guard');

set local role service_role;
select is(public.agent_quiet_at(plant_id, '2026-12-15 02:05Z'), in_quiet_hours,
          'the write guard agrees with the tick clock in Havana')
from public.agent_due_plants('2026-12-15 02:05Z') where plant_id = 'dddddddd-0000-4000-8000-000000000002';
select ok(not public.agent_quiet_at('dddddddd-0000-4000-8000-000000000001', '2026-12-14 21:59:59Z')
          and public.agent_quiet_at('dddddddd-0000-4000-8000-000000000001', '2026-12-14 22:00Z')
          and not public.agent_quiet_at('dddddddd-0000-4000-8000-000000000001', '2026-12-15 07:00Z'),
          'the guard includes quiet_start and excludes quiet_end');

insert into public.chat_messages (plant_id, role, kind, trigger, content, payload)
values ('dddddddd-0000-4000-8000-000000000001', 'plant', 'care_prompt', 'mood_change', 'Thirsty',
        '{"care_kind":"watered","title":"Water me?","body":"One glass","actions":[]}');
create function pg_temp.schedule(key text, due timestamptz default now() + interval '1 hour')
returns public.reminders language sql as $$
  select public.reminder_set('44444444-4444-4444-8444-444444444444', plant_id, due, id, null, key)
    from public.chat_messages where plant_id = 'dddddddd-0000-4000-8000-000000000001' and kind = 'care_prompt'
$$;
create temp table original as select * from pg_temp.schedule('first-key');
select is((pg_temp.schedule('first-key')).id, (select id from original), 'a retry returns the same pending row');
select throws_ok($$select pg_temp.schedule('short')$$, '22023', 'invalid_idempotency_key', 'short keys fail');
select throws_ok($$select pg_temp.schedule(repeat('a',65))$$, '22023', 'invalid_idempotency_key', 'long keys fail');
select throws_ok($$select pg_temp.schedule('fresh-key',now())$$, '22023', 'invalid_remind_at', 'new reminders must be future');
select throws_ok($$select public.reminder_set('55555555-5555-4555-8555-555555555555',
                   'dddddddd-0000-4000-8000-000000000001',now(),null,null,'first-key')$$,
                 'P0002', 'plant_not_found', 'ownership is checked before replay');

select public.care_log_apply('44444444-4444-4444-8444-444444444444','dddddddd-0000-4000-8000-000000000001',array['watered']);
select is((select id from pg_temp.schedule('first-key') where cancelled_at is not null),
          (select id from original), 'a retry after care returns the original cancellation');
select is((select count(*) from public.reminders where plant_id = 'dddddddd-0000-4000-8000-000000000001'
           and cancelled_at is null and sent_at is null), 0::bigint, 'care stays logged without another reminder');
create temp table replacement as select * from pg_temp.schedule('second-key');
select is((pg_temp.schedule('first-key', now() - interval '1 minute')).id, (select id from original),
          'replays still resolve after the requested time');
select is((select id from public.reminders where plant_id = 'dddddddd-0000-4000-8000-000000000001'
           and cancelled_at is null and sent_at is null), (select id from replacement), 'a newer reminder survives replay');
update public.reminders set sent_at = now() where id = (select id from replacement);
select is((select id from pg_temp.schedule('second-key') where sent_at is not null),
          (select id from replacement), 'a sent reminder stays sent on replay');
select is((select count(*) from public.reminders where plant_id = 'dddddddd-0000-4000-8000-000000000001'),
          2::bigint, 'only distinct keys created reminders');
select is((public.reminder_set('44444444-4444-4444-8444-444444444444','dddddddd-0000-4000-8000-000000000002',
           now() + interval '1 hour',null,null,'first-key')).plant_id, 'dddddddd-0000-4000-8000-000000000002'::uuid,
          'another plant can reuse the key');
reset role;

update public.reminders set created_at = now() - interval '7 days 1 second' where id = (select id from original);
update public.reminders set created_at = now() - interval '7 days' where id = (select id from replacement);
select is((select schedule from cron.job where jobname = 'olvar-reminder-requests-purge' and active),
          '40 3 * * *', 'the reminder key purge runs daily with the care log purge');
select lives_ok((select command from cron.job where jobname = 'olvar-reminder-requests-purge'),
                'the reminder key purge runs');
select results_eq($$select reminder_id from agent_private.reminder_requests
                    where plant_id = 'dddddddd-0000-4000-8000-000000000001'$$,
                  $$select id from replacement$$, 'only keys older than seven days expire');
select is((select count(*) from public.reminders where plant_id = 'dddddddd-0000-4000-8000-000000000001'),
          2::bigint, 'purging old keys preserves reminder history');

insert into public.readings (device_id, recorded_at, received_at, boot_id, seq, uptime_ms, temperature_c,
                             humidity_pct, lux, soil_raw)
select 'timing-first', ts, ts, 'bbbbbbbb', i, 0, 23, 50, 1400, 2500
from generate_series(0,2880) g(i)
cross join lateral (select current_date + time '22:05' - i * interval '1 minute' as ts) t;
insert into agent_private.care_day_records
select p.id, c.* from public.plants p cross join lateral
  agent_private.care_days(p.id,p.created_at,p.timezone,current_date + time '22:05') c
 where p.id = 'dddddddd-0000-4000-8000-000000000001' and c.day between current_date-3 and current_date-1;
create view pg_temp.overview as
select agent_private.care_overview_at('dddddddd-0000-4000-8000-000000000001',current_date + time '22:05') as care;
select is((select care #>> '{week,5,streak_ok}' from pg_temp.overview), 'false', 'the old calibration broke yesterday');
insert into public.rollup_seals (device_id, sealed_before) values ('timing-first', current_date-2);
insert into agent_private.care_day_records values ('dddddddd-0000-4000-8000-000000000002',current_date-1,true,true,false);
set local role authenticated;
set local request.jwt.claims = '{"sub":"44444444-4444-4444-8444-444444444444","role":"authenticated"}';
update public.devices set soil_dry_raw = 3800, soil_wet_raw = 1200 where id = 'timing-first';
update public.devices set soil_dry_raw = 3000 where id = 'timing-second';
select is((select count(*) from agent_private.care_day_records where plant_id = 'dddddddd-0000-4000-8000-000000000002'),
          1::bigint, 'an identical calibration or another plant changing leaves the cache alone');
update public.devices set soil_wet_raw = 1100 where id = 'timing-second';
select ok((select observed and needs_care and not streak_ok from agent_private.care_day_records
           where plant_id = 'dddddddd-0000-4000-8000-000000000002' and day = current_date-1),
          'a sensor without readings preserves the saved day');
reset role;
select is(array(select day from agent_private.care_day_records where plant_id = 'dddddddd-0000-4000-8000-000000000001'
                 and day between current_date-3 and current_date-1 order by day),
          array[current_date-3, current_date-2, current_date-1], 'all three saved days remain archived');
select is((select care #>> '{week,5,streak_ok}' from pg_temp.overview), 'false', 'recalibration cannot repair yesterday');
select is((select care ->> 'streak_days' from pg_temp.overview), '1', 'only the current day uses the new calibration');
create temp table recalibrated as select * from pg_temp.overview;
insert into public.readings (device_id, recorded_at, boot_id, seq, uptime_ms, temperature_c, humidity_pct, lux, soil_raw)
values ('timing-first',current_date-1 + time '18:00:30','abcdabcd',0,0,23,50,1400,2500);
select is((select care from pg_temp.overview), (select care from recalibrated),
          'a late reading with identical values does not change the recalibrated overview');
select * from finish();
rollback;
