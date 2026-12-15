begin;
create extension if not exists pgtap with schema extensions;
set local timezone = 'UTC';
select plan(8);

insert into auth.users (id, email) values ('33333333-3333-4333-8333-333333333333', 'fixes@test.local');
insert into public.plants (id, owner_id, profile_id, nickname, timezone) values
 ('cccccccc-0000-4000-8000-000000000001','33333333-3333-4333-8333-333333333333','spathiphyllum','moved','UTC'),
 ('cccccccc-0000-4000-8000-000000000002','33333333-3333-4333-8333-333333333333','spathiphyllum','twin','Asia/Seoul'),
 ('cccccccc-0000-4000-8000-000000000003','33333333-3333-4333-8333-333333333333','spathiphyllum','sealed','UTC');

select throws_ok($$update public.agent_settings set quiet_start = '24:00'
                   where plant_id = 'cccccccc-0000-4000-8000-000000000001'$$,
                 '23514', null, 'quiet_start 24:00 is rejected');
select throws_ok($$update public.agent_settings set quiet_end = '24:00:00'
                   where plant_id = 'cccccccc-0000-4000-8000-000000000001'$$,
                 '23514', null, 'quiet_end 24:00 is rejected');
select lives_ok($$update public.agent_settings set quiet_start = '23:59', quiet_end = '00:00'
                  where plant_id = 'cccccccc-0000-4000-8000-000000000001'$$, 'the last minute and midnight stay valid');
update public.agent_settings set quiet_start = '22:00', quiet_end = '07:00'
 where plant_id = 'cccccccc-0000-4000-8000-000000000001';

insert into public.devices (id, owner_id, plant_id, status, soil_dry_raw, soil_wet_raw)
select 'fix-'||nickname, owner_id, id, 'online', 3000, 1000 from public.plants
 where owner_id = '33333333-3333-4333-8333-333333333333';
update public.plants set created_at = case nickname when 'sealed' then timestamptz '2026-11-01' else '2026-12-01' end
 where owner_id = '33333333-3333-4333-8333-333333333333';
insert into public.readings (device_id, recorded_at, received_at, boot_id, seq, uptime_ms, temperature_c,
                             humidity_pct, lux, soil_raw)
select d, ts, ts, '00000001', i, 0, 22, 50, 500, 1800
from unnest(array['fix-moved','fix-twin']) d cross join generate_series(0, 780) g(i)
cross join lateral (select timestamptz '2026-12-05 00:00Z' + i * interval '1 min' as ts) t;

insert into agent_private.care_day_records (plant_id, day, observed, needs_care, streak_ok)
select 'cccccccc-0000-4000-8000-000000000001', c.day, c.observed, c.needs_care, c.streak_ok
from agent_private.care_days('cccccccc-0000-4000-8000-000000000001', '2026-12-01', 'UTC', '2026-12-08 12:00Z') c
where c.day < '2026-12-08';
create temp table original as
select agent_private.care_overview_at('cccccccc-0000-4000-8000-000000000001', '2026-12-08 12:00Z') as care;
select isnt((select care->>'streak_days' from original),
            agent_private.care_overview_at('cccccccc-0000-4000-8000-000000000002', '2026-12-08 12:00Z')->>'streak_days',
            'a fresh calculation in Seoul would break the original streak');
update public.plants set timezone = 'Asia/Seoul' where id = 'cccccccc-0000-4000-8000-000000000001';

select is(agent_private.care_overview_at('cccccccc-0000-4000-8000-000000000001', '2026-12-08 12:00Z') #> '{week}',
          (select care->'week' from original),
          'a timezone change preserves the original week even when the new light window differs');
select is(agent_private.care_overview_at('cccccccc-0000-4000-8000-000000000001', '2026-12-08 12:00Z') ->> 'streak_days',
          (select care->>'streak_days' from original),
          'the original streak survives the timezone change');

insert into public.rollup_seals (device_id, sealed_before) values ('fix-sealed', '2026-12-04 00:00Z');
insert into public.readings (device_id, recorded_at, received_at, boot_id, seq, uptime_ms, temperature_c,
                             humidity_pct, lux, soil_raw)
select 'fix-sealed', ts, ts, '00000002', i, 0, 22, 50, 500, 1800
from generate_series(0, 60) g(i)
cross join lateral (select timestamptz '2026-12-04 00:00Z' + i * interval '1 min' as ts) t;
insert into agent_private.care_day_records (plant_id, day, observed, needs_care, streak_ok)
select 'cccccccc-0000-4000-8000-000000000003', d::date, true, false, true
from generate_series(timestamp '2026-12-01', '2026-12-06', interval '1 day') d;
update public.plants set timezone = 'Asia/Seoul' where id = 'cccccccc-0000-4000-8000-000000000003';
select is(array(select day::text from agent_private.care_day_records
                 where plant_id = 'cccccccc-0000-4000-8000-000000000003' and observed order by day),
          array['2026-12-01','2026-12-02','2026-12-03','2026-12-04','2026-12-05','2026-12-06'],
          'saved days on either side of the raw retention cutoff are final');
create temp table saved as select * from agent_private.care_day_records
 where plant_id = 'cccccccc-0000-4000-8000-000000000003';
update public.plants set nickname = 'renamed' where id = 'cccccccc-0000-4000-8000-000000000003';
select set_eq($$select * from agent_private.care_day_records where plant_id = 'cccccccc-0000-4000-8000-000000000003'$$,
              $$select * from saved$$, 'other plant updates leave the records alone');

select * from finish();
rollback;
