begin;
create extension if not exists pgtap with schema extensions;
set local timezone = 'UTC';
select plan(162);

insert into auth.users (id, email) values ('66666666-6666-4666-8666-666666666666', 'final@test.local');

create function pg_temp.start_plant(zone_name text, completed integer, last_day_soil integer default 2000)
returns void language plpgsql as $$
declare
  first_day date := (now() at time zone zone_name)::date - completed;
begin
  insert into public.plants (id, owner_id, profile_id, nickname, timezone) values
    ('eeeeeeee-0000-4000-8000-000000000001','66666666-6666-4666-8666-666666666666','spathiphyllum','final',
     zone_name);
  update public.agent_settings set quiet_start = quiet_end where plant_id = 'eeeeeeee-0000-4000-8000-000000000001';
  insert into public.devices (id, owner_id, plant_id, status, soil_dry_raw, soil_wet_raw)
  values ('original','66666666-6666-4666-8666-666666666666','eeeeeeee-0000-4000-8000-000000000001','online',3000,1000);
  update public.plants set created_at = first_day::timestamp at time zone zone_name
   where id = 'eeeeeeee-0000-4000-8000-000000000001';
  insert into public.readings (device_id, recorded_at, received_at, boot_id, seq, uptime_ms, temperature_c,
                               humidity_pct, lux, soil_raw)
  select 'original', ts, ts, 'abcd1234', d * 1440 + i, 0, 23, 50, 1400,
         case when d = completed - 1 then last_day_soil else 2000 end
  from generate_series(0,completed-1) d cross join generate_series(0,780,3) i
  cross join lateral (select (first_day + d + time '04:00' + i * interval '1 minute') at time zone zone_name as ts) t;
end $$;

create function pg_temp.replace_probe() returns void language sql as $$
  update public.devices set plant_id = null where id = 'original';
  insert into public.devices (id, owner_id, plant_id, status)
  values ('replacement','66666666-6666-4666-8666-666666666666','eeeeeeee-0000-4000-8000-000000000001','online')
$$;

create view pg_temp.saved as
select * from agent_private.care_day_records where plant_id = 'eeeeeeee-0000-4000-8000-000000000001';

create function pg_temp.healthy_days() returns integer language sql as $$
  select count(*)::integer from pg_temp.saved where observed and not needs_care and streak_ok
$$;

create function pg_temp.care(at_time timestamptz default now()) returns jsonb language sql as $$
  select agent_private.care_overview_at('eeeeeeee-0000-4000-8000-000000000001', at_time)
$$;

create function pg_temp.check_today(expected_mood text, expected_days integer, label text)
returns setof text language plpgsql as $$
declare
  overview jsonb := pg_temp.care();
begin
  return next is((select mood from public.plant_mood_v where plant_id = 'eeeeeeee-0000-4000-8000-000000000001'),
                 expected_mood, label || ' uses the current sensor and settings for mood');
  return next is((overview->>'streak_days')::integer, expected_days, label || ' counts the right observed days');
  return next ok(jsonb_array_length(overview->'week') = 7
                 and overview #> '{week,6}' @> jsonb_build_object('date', overview->>'today', 'is_today', true,
                                                                 'streak_ok', true, 'needs_care', false),
                 label || ' ends the week with the current local date and flags');
end $$;

savepoint scenario;
select pg_temp.start_plant('Asia/Seoul', 4);
select is(pg_temp.care()->>'streak_days', '4', 'Seoul has four observed days before the nightly archive');
savepoint before_archive;
insert into agent_private.care_day_records
select p.id, c.* from public.plants p
cross join lateral agent_private.care_days(p.id, p.created_at, p.timezone, now()) c
where p.id = 'eeeeeeee-0000-4000-8000-000000000001' and c.observed
  and c.day < (now() at time zone p.timezone)::date - 1;
select is(pg_temp.healthy_days(), 3, 'only yesterday is pending after the previous Seoul archive');
select pg_temp.replace_probe();
update public.devices set soil_dry_raw = 3000, soil_wet_raw = 1000 where id = 'replacement';
select is(pg_temp.healthy_days(), 4, 'replacement adds yesterday to the three previously saved days');
select * from pg_temp.check_today('no_data', 4, 'a calibrated replacement after a partial archive');
rollback to before_archive;
select pg_temp.replace_probe();
select is(pg_temp.healthy_days(), 4, 'unlink saves all four days with the outgoing probe');
select * from pg_temp.check_today('no_data', 4, 'a blank replacement');
update public.devices set soil_dry_raw = 3000, soil_wet_raw = 1000 where id = 'replacement';
select * from pg_temp.check_today('no_data', 4, 'calibration of the new probe');
insert into public.readings (device_id, recorded_at, boot_id, seq, uptime_ms, temperature_c, humidity_pct, lux, soil_raw)
values ('replacement', now(), 'bbbb1111', 1, 0, 23, 50, 1400, 2800);
select * from pg_temp.check_today('thirsty', 5, 'the first sample from the new probe');
update public.devices set plant_id = null where id = 'replacement';
select * from pg_temp.check_today('no_data', 4, 'unlinking removes only the live observation');
insert into public.devices (id, owner_id, status, created_at)
values ('spare','66666666-6666-4666-8666-666666666666','online',now() - interval '30 days');
insert into public.readings (device_id, recorded_at, boot_id, seq, uptime_ms, soil_raw)
select 'spare', recorded_at, boot_id, seq, 0, 2800 from public.readings where device_id = 'original';
select is(pg_temp.healthy_days(), 4, 'unlinked backfill cannot change saved days');
update public.devices set plant_id = 'eeeeeeee-0000-4000-8000-000000000001', soil_dry_raw = 3000, soil_wet_raw = 1000
 where id = 'spare';
select is(pg_temp.healthy_days(), 4, 'linking and calibrating a spare with conflicting history preserves every day');
select * from pg_temp.check_today('offline', 4, 'a spare with old readings');
rollback to scenario;

select pg_temp.start_plant('Pacific/Auckland', 2);
select public.apply_retention();
select is(pg_temp.healthy_days(), 2, 'retention saved both Auckland days');
select pg_temp.replace_probe();
savepoint in_auckland;
update public.plants set timezone = 'Etc/GMT+12' where nickname = 'final';
select is(pg_temp.healthy_days(), 2, 'UTC-12 preserves both Auckland records after replacement');
with repeated as (
  select max(day) as day, pg_temp.care((max(day) + time '12:00') at time zone 'Etc/GMT+12') as overview
  from pg_temp.saved
)
select ok(overview->>'today' = day::text and overview->>'streak_days' = '2'
          and overview #>> '{week,6,date}' = day::text and jsonb_array_length(overview->'week') = 7,
          'both observed days count when the last saved Auckland date is today in UTC-12')
from repeated;
update public.plants set timezone = 'Pacific/Auckland' where nickname = 'final';
select is(pg_temp.healthy_days(), 2, 'the UTC-12 round trip keeps both Auckland records');
select * from pg_temp.check_today('no_data', 2, 'returning from UTC-12');
rollback to in_auckland;
update public.plants set timezone = 'Pacific/Honolulu' where nickname = 'final';
select is(pg_temp.healthy_days(), 2, 'Honolulu keeps both saved dates');
select * from pg_temp.check_today('no_data', 2, 'moving west');
update public.plants set timezone = 'Pacific/Auckland' where nickname = 'final';
select is(pg_temp.healthy_days(), 2, 'Auckland still has both saved dates after moving back');
select * from pg_temp.check_today('no_data', 2, 'returning to Auckland');
rollback to scenario;

select pg_temp.start_plant('Pacific/Auckland', 2);
update public.devices set soil_wet_raw = 1100 where id = 'original';
select is(pg_temp.healthy_days(), 2, 'calibrating the old probe seals both days before retention');
select * from pg_temp.check_today('offline', 2, 'the recalibrated old probe');
select pg_temp.replace_probe();
select * from pg_temp.check_today('no_data', 2, 'replacement before retention');
rollback to scenario;

select pg_temp.start_plant('Pacific/Kiritimati', 2, 2800);
update public.plants set timezone = 'Pacific/Honolulu' where nickname = 'final';
select pg_temp.replace_probe();
insert into public.readings (device_id, recorded_at, boot_id, seq, uptime_ms, temperature_c, humidity_pct, lux)
values ('replacement', now(), 'bbbb1111', 1, 0, 23, 50, 1400);
select is((select mood from public.plant_mood_v where plant_id = 'eeeeeeee-0000-4000-8000-000000000001'),
          'thriving', 'mood follows the live probe on a repeated local date');
select is(pg_temp.care()->>'streak_days', '0', 'a repeated date keeps its original streak break');
select ok(jsonb_array_length(pg_temp.care()->'week') = 7
          and pg_temp.care() #> '{week,6}' @> '{"is_today":true,"streak_ok":false,"needs_care":true}'::jsonb,
          'a repeated day retains its saved flags and appears exactly once');
rollback to scenario;

select pg_temp.start_plant('UTC', 2);
insert into public.readings (device_id, recorded_at, boot_id, seq, uptime_ms, temperature_c, humidity_pct, lux, soil_raw)
values ('original', now(), 'bbbb1111', 1, 0, 23, 50, 1400, 2000);
select * from pg_temp.check_today('thriving', 3, 'a healthy live day');
savepoint input;
update public.plants set threshold_overrides = '{"soil_pct":{"low":55,"ok_low":55}}' where nickname = 'final';
select is(pg_temp.healthy_days(), 2, 'a stricter override seals yesterday under the former target');
select * from pg_temp.check_today('thirsty', 3, 'a stricter override');
insert into public.readings (device_id, recorded_at, boot_id, seq, uptime_ms, soil_raw)
select 'original', current_date + i * interval '1 minute', 'cccc1111', i, 0, 2000 from generate_series(0,720) i;
select is(pg_temp.care(current_date + interval '1 hour') #>> '{week,6,needs_care}', 'true',
          'the live day shows an hour of need under the new target');
select is(pg_temp.care(current_date + interval '12 hours')->>'streak_days', '0',
          'twelve hours of live need still break the streak');
rollback to input;

update public.devices set soil_dry_raw = 2200 where id = 'original';
select is(pg_temp.healthy_days(), 2, 'calibration seals the days with the old endpoints');
select * from pg_temp.check_today('thirsty', 3, 'changed soil calibration');
rollback to input;

update public.plant_profiles
   set thresholds = thresholds || '{"soil_pct":{"low":55,"ok_low":55,"high":90,"critical_low":20,"ok_high":85}}'::jsonb
 where id = 'spathiphyllum';
select is(pg_temp.healthy_days(), 2, 'preset edits preserve the original target');
select * from pg_temp.check_today('thirsty', 3, 'changed preset');
rollback to input;

insert into public.plant_profiles (id, common_name, scientific_name, thresholds, care_notes)
select 'strict', common_name, scientific_name,
       thresholds || '{"soil_pct":{"low":55,"ok_low":55,"high":90,"critical_low":20,"ok_high":85}}'::jsonb, care_notes
from public.plant_profiles where id = 'spathiphyllum';
update public.plants set profile_id = 'strict' where nickname = 'final';
select is(pg_temp.healthy_days(), 2, 'switching profiles saves the days under the old profile');
select * from pg_temp.check_today('thirsty', 3, 'switching profiles');
rollback to input;

update public.plants set timezone = 'Asia/Seoul' where nickname = 'final';
select is(pg_temp.healthy_days(), 2, 'the old timezone sets the boundaries for both completed days');
select * from pg_temp.check_today('thriving', 3 + ((now() at time zone 'Asia/Seoul')::date - current_date),
                                    'moving east');
insert into public.readings (device_id, recorded_at, boot_id, seq, uptime_ms, temperature_c, humidity_pct, lux, soil_raw)
values ('original', current_date + time '15:00', 'dddd1111', 1, 0, 23, 50, 1400, 2000);
select is(pg_temp.care(current_date + time '14:59')->>'streak_days', '3',
          'before Seoul midnight the two saved UTC days and one live day count');
select is(pg_temp.care(current_date + time '15:01')->>'streak_days', '4',
          'the first reading at Seoul midnight adds a fourth observed day');
rollback to input;

delete from public.devices where id = 'original';
select is(pg_temp.healthy_days(), 2, 'deleting the sensor saves both days before its readings cascade');
select * from pg_temp.check_today('no_data', 2, 'deleting the sensor');
rollback to input;

select public.apply_retention();
select throws_ok('update agent_private.care_day_records set day = day', '55000', 'care_day_is_final',
                 'even a no-op update is rejected');
select throws_ok('delete from agent_private.care_day_records', '55000', 'care_day_is_final',
                 'direct deletion is rejected');
select lives_ok($$insert into agent_private.care_day_records
                  select plant_id, day, false, true, false from pg_temp.saved$$,
                'an attempted duplicate insert is a no-op');
update public.plants set threshold_overrides = '{"soil_pct":{"low":55,"ok_low":55}}' where nickname = 'final';
select is(pg_temp.healthy_days(), 2, 'the saved rows survive stricter targets and duplicate inserts');
select * from pg_temp.check_today('thirsty', 3, 'changing targets after retention');
select ok(to_regprocedure('agent_cron.reopen_recomputable_care_days(uuid)') is null
          and to_regprocedure('agent_cron.invalidate_late_care_days()') is null,
          'no function can reopen saved days');
select ok(not has_function_privilege('authenticated', 'agent_cron.seal_care_days(uuid)', 'execute')
          and not has_table_privilege('authenticated', 'agent_private.care_day_records', 'insert,update,delete'),
          'clients cannot write saved days or invoke the sealing helper');
rollback to scenario;

select pg_temp.start_plant('UTC', 2);
select public.apply_retention();
select is(pg_temp.healthy_days(), 2, 'retention saved both days before the removal checks');
savepoint removal;
select lives_ok($$delete from public.plants where id = 'eeeeeeee-0000-4000-8000-000000000001'$$,
                'deleting a plant with saved days succeeds');
select is((select count(*)::integer from agent_private.care_day_records
            where plant_id = 'eeeeeeee-0000-4000-8000-000000000001'), 0,
          'deleting the plant removes its saved days');
rollback to removal;
select lives_ok($$delete from auth.users where id = '66666666-6666-4666-8666-666666666666'$$,
                'deleting the owner account with saved days succeeds');
select is((select count(*)::integer from agent_private.care_day_records
            where plant_id = 'eeeeeeee-0000-4000-8000-000000000001'), 0,
          'deleting the owner account removes the saved days of its plants');
rollback to removal;
select throws_ok($$delete from agent_private.care_day_records where plant_id = 'eeeeeeee-0000-4000-8000-000000000001'$$,
                 '55000', 'care_day_is_final', 'a direct delete while the plant exists is still rejected');
select throws_ok($$update agent_private.care_day_records set observed = not observed$$,
                 '55000', 'care_day_is_final', 'a direct update while the plant exists is still rejected');
select throws_ok('truncate agent_private.care_day_records', '55000', 'care_day_is_final',
                 'truncating saved days is rejected');
select is(pg_temp.healthy_days(), 2, 'saved days survive the rejected removals');
rollback to scenario;

insert into public.plants (id, owner_id, profile_id, nickname, timezone, created_at) values
  ('eeeeeeee-0000-4000-8000-000000000001','66666666-6666-4666-8666-666666666666','spathiphyllum','final','UTC',
   current_date - 1 + time '18:00');
create function pg_temp.owner_streak() returns integer language plpgsql as $$
declare
  streak integer;
begin
  set local role authenticated;
  perform pg_catalog.set_config('request.jwt.claims',
    '{"sub":"66666666-6666-4666-8666-666666666666","role":"authenticated"}', true);
  streak := (public.care_overview('eeeeeeee-0000-4000-8000-000000000001')->>'streak_days')::integer;
  reset role;
  return streak;
end $$;
savepoint first_link;
insert into public.devices (id, owner_id, plant_id, status)
values ('first','66666666-6666-4666-8666-666666666666','eeeeeeee-0000-4000-8000-000000000001','online');
select ok((select count(*) from pg_temp.saved) = 1
          and exists (select 1 from pg_temp.saved where day = current_date - 1 and not observed),
          'linking the first sensor of a plant saves yesterday as unobserved');
select is(pg_temp.owner_streak(), 0, 'the owner sees no streak right after the first link');
insert into public.readings (device_id, recorded_at, boot_id, seq, uptime_ms, temperature_c, humidity_pct, lux, soil_raw)
values ('first', current_date - 1 + time '23:00', 'abcd1234', 1, 0, 23, 50, 1400, 2000);
select is(pg_temp.owner_streak(), 0, 'a late reading for yesterday does not start a streak');
update public.devices set soil_dry_raw = 3000, soil_wet_raw = 1000 where id = 'first';
select ok((select count(*) from pg_temp.saved) = 1
          and exists (select 1 from pg_temp.saved where day = current_date - 1 and not observed),
          'a late reading and a calibration after the first link leave yesterday unobserved');
select is(pg_temp.owner_streak(), 0, 'calibrating after the late reading keeps the streak at zero');
select public.apply_retention();
select ok((select count(*) from pg_temp.saved) = 1
          and exists (select 1 from pg_temp.saved where day = current_date - 1 and not observed),
          'retention after the late reading keeps yesterday unobserved');
select is(pg_temp.owner_streak(), 0, 'retention after the late reading keeps the streak at zero');
rollback to first_link;
insert into public.devices (id, owner_id, plant_id, status, soil_dry_raw, soil_wet_raw)
values ('first','66666666-6666-4666-8666-666666666666','eeeeeeee-0000-4000-8000-000000000001','online',3000,1000);
select ok((select count(*) from pg_temp.saved) = 1
          and exists (select 1 from pg_temp.saved where day = current_date - 1 and not observed),
          'a first link that arrives already calibrated also saves yesterday as unobserved');
insert into public.readings (device_id, recorded_at, boot_id, seq, uptime_ms, temperature_c, humidity_pct, lux, soil_raw)
values ('first', current_date - 1 + time '23:00', 'bbbb1111', 1, 0, 23, 50, 1400, 2000);
update public.devices set soil_wet_raw = 1100 where id = 'first';
select ok((select count(*) from pg_temp.saved) = 1
          and exists (select 1 from pg_temp.saved where day = current_date - 1 and not observed),
          'a late reading and a recalibration after a calibrated first link leave yesterday unobserved');
select is(pg_temp.owner_streak(), 0, 'the owner sees no streak after a calibrated first link and a late reading');
rollback to scenario;

insert into public.plant_profiles (id, common_name, scientific_name, thresholds, care_notes)
select 'strict', common_name, scientific_name,
       thresholds || '{"soil_pct":{"low":55,"ok_low":55,"high":90,"critical_low":20,"ok_high":85}}'::jsonb, care_notes
from public.plant_profiles where id = 'spathiphyllum';

create function pg_temp.prepare_link_path(device_state text, with_saved boolean) returns setof text
language plpgsql as $$
begin
  insert into public.plants (id, owner_id, profile_id, nickname, timezone) values
    ('eeeeeeee-0000-4000-8000-000000000001','66666666-6666-4666-8666-666666666666','spathiphyllum','final','UTC');
  if device_state is not null then
    insert into public.devices (id, owner_id, plant_id, status)
    values ('probe','66666666-6666-4666-8666-666666666666',
            case device_state when 'linked' then 'eeeeeeee-0000-4000-8000-000000000001'::uuid end, 'online');
  end if;
  update public.plants set created_at = current_date - 2 + time '18:00'
   where id = 'eeeeeeee-0000-4000-8000-000000000001';
  if with_saved then
    insert into agent_private.care_day_records
    values ('eeeeeeee-0000-4000-8000-000000000001', current_date - 2, false, false, true);
  end if;
  return next ok(not exists (select 1 from pg_temp.saved where day = current_date - 1),
                 format('yesterday is pending before the change (%s, saved %s)', coalesce(device_state, 'none'),
                        with_saved));
end $$;

create function pg_temp.yesterday_sealed(path text, with_saved boolean) returns setof text language plpgsql as $$
declare
  plant uuid := 'eeeeeeee-0000-4000-8000-000000000001';
  probe text;
begin
  return next ok((select count(*) from pg_temp.saved) = 2
                 and exists (select 1 from pg_temp.saved where day = current_date - 1 and not observed),
                 format('%s seals yesterday with the old inputs (saved %s)', path, with_saved));
  select id into probe from public.devices where plant_id = plant;
  if not found then
    insert into public.devices (id, owner_id, plant_id, status)
    values ('replacement','66666666-6666-4666-8666-666666666666',plant,'online') returning id into probe;
  end if;
  insert into public.readings (device_id, recorded_at, boot_id, seq, uptime_ms, soil_raw)
  select probe, (current_date - 1 + time '23:00') at time zone timezone, 'abcd1234', 1, 0, 2000
    from public.plants where id = plant;
  update public.devices set soil_dry_raw = 3100, soil_wet_raw = 1100 where id = probe;
  return next is((select count(*) from pg_temp.saved where day in (current_date - 2, current_date - 1)
                   and not observed and not needs_care and streak_ok), 2::bigint,
                 format('late data and recalibration after %s preserve both days (saved %s)', path, with_saved));
end $$;
savepoint link_paths;

select * from pg_temp.prepare_link_path(null, false);
insert into public.devices (id, owner_id, plant_id, status)
values ('probe','66666666-6666-4666-8666-666666666666','eeeeeeee-0000-4000-8000-000000000001','online');
select pg_temp.yesterday_sealed('inserting a linked device', false);
rollback to link_paths;
select * from pg_temp.prepare_link_path(null, true);
insert into public.devices (id, owner_id, plant_id, status)
values ('probe','66666666-6666-4666-8666-666666666666','eeeeeeee-0000-4000-8000-000000000001','online');
select pg_temp.yesterday_sealed('inserting a linked device', true);
rollback to link_paths;

select * from pg_temp.prepare_link_path('unlinked', false);
update public.devices set plant_id = 'eeeeeeee-0000-4000-8000-000000000001' where id = 'probe';
select pg_temp.yesterday_sealed('attaching a device', false);
rollback to link_paths;
select * from pg_temp.prepare_link_path('unlinked', true);
update public.devices set plant_id = 'eeeeeeee-0000-4000-8000-000000000001' where id = 'probe';
select pg_temp.yesterday_sealed('attaching a device', true);
rollback to link_paths;

select * from pg_temp.prepare_link_path('linked', false);
update public.devices set plant_id = null where id = 'probe';
select pg_temp.yesterday_sealed('detaching the device', false);
rollback to link_paths;
select * from pg_temp.prepare_link_path('linked', true);
update public.devices set plant_id = null where id = 'probe';
select pg_temp.yesterday_sealed('detaching the device', true);
rollback to link_paths;

select * from pg_temp.prepare_link_path('linked', false);
update public.devices set soil_dry_raw = 3000, soil_wet_raw = 1000 where id = 'probe';
select pg_temp.yesterday_sealed('calibrating the device', false);
rollback to link_paths;
select * from pg_temp.prepare_link_path('linked', true);
update public.devices set soil_dry_raw = 3000, soil_wet_raw = 1000 where id = 'probe';
select pg_temp.yesterday_sealed('calibrating the device', true);
rollback to link_paths;

select * from pg_temp.prepare_link_path('linked', false);
delete from public.devices where id = 'probe';
select pg_temp.yesterday_sealed('deleting the device', false);
rollback to link_paths;
select * from pg_temp.prepare_link_path('linked', true);
delete from public.devices where id = 'probe';
select pg_temp.yesterday_sealed('deleting the device', true);
rollback to link_paths;

select * from pg_temp.prepare_link_path('linked', false);
update public.plants set timezone = 'Asia/Seoul' where nickname = 'final';
select pg_temp.yesterday_sealed('changing the timezone', false);
rollback to link_paths;
select * from pg_temp.prepare_link_path('linked', true);
update public.plants set timezone = 'Asia/Seoul' where nickname = 'final';
select pg_temp.yesterday_sealed('changing the timezone', true);
rollback to link_paths;

select * from pg_temp.prepare_link_path('linked', false);
update public.plants set threshold_overrides = '{"soil_pct":{"low":55,"ok_low":55}}' where nickname = 'final';
select pg_temp.yesterday_sealed('changing thresholds', false);
rollback to link_paths;
select * from pg_temp.prepare_link_path('linked', true);
update public.plants set threshold_overrides = '{"soil_pct":{"low":55,"ok_low":55}}' where nickname = 'final';
select pg_temp.yesterday_sealed('changing thresholds', true);
rollback to link_paths;

select * from pg_temp.prepare_link_path('linked', false);
update public.plants set profile_id = 'strict' where nickname = 'final';
select pg_temp.yesterday_sealed('switching the profile', false);
rollback to link_paths;
select * from pg_temp.prepare_link_path('linked', true);
update public.plants set profile_id = 'strict' where nickname = 'final';
select pg_temp.yesterday_sealed('switching the profile', true);
rollback to link_paths;

select * from pg_temp.prepare_link_path('linked', false);
update public.plant_profiles
   set thresholds = thresholds || '{"soil_pct":{"low":55,"ok_low":55}}'::jsonb
 where id = 'spathiphyllum';
select pg_temp.yesterday_sealed('editing the preset', false);
rollback to link_paths;
select * from pg_temp.prepare_link_path('linked', true);
update public.plant_profiles
   set thresholds = thresholds || '{"soil_pct":{"low":55,"ok_low":55}}'::jsonb
 where id = 'spathiphyllum';
select pg_temp.yesterday_sealed('editing the preset', true);

select * from finish();
rollback;
