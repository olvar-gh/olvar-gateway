begin;
create extension if not exists pgtap with schema extensions;
set local timezone = 'UTC';
select plan(13);

delete from public.plants where false;
select ok(exists (
  select from pg_locks where pid = pg_backend_pid() and locktype = 'advisory'
    and classid = 0 and objid = 727001 and objsubid = 1 and mode = 'ExclusiveLock' and granted
), 'plant deletion takes the retention lock at statement start even without any rows or cascades');

insert into auth.users (id, email) values ('77777777-7777-4777-8777-777777777778','backfill@test.local');
insert into public.plants (id, owner_id, profile_id, nickname, timezone) values
  ('eeeeeeee-0000-4000-8000-000000000002','77777777-7777-4777-8777-777777777778','spathiphyllum','gap','Asia/Seoul');
insert into public.devices (id, owner_id, plant_id, status) values
  ('gap-probe','77777777-7777-4777-8777-777777777778','eeeeeeee-0000-4000-8000-000000000002','online');

create view pg_temp.local_day as select (now() at time zone 'Asia/Seoul')::date - 1 as yesterday;
update public.plants set created_at = (select yesterday::timestamp at time zone 'Asia/Seoul' from pg_temp.local_day)
 where id = 'eeeeeeee-0000-4000-8000-000000000002';
insert into public.readings (device_id, recorded_at, received_at, boot_id, seq, uptime_ms, temperature_c)
select 'gap-probe', ts, ts + interval '1 second', '11111111', i, i * 60000, 14
from pg_temp.local_day cross join generate_series(0,780) i
cross join lateral (select (yesterday + time '08:00' + i * interval '1 minute') at time zone 'Asia/Seoul' as ts) t
where i not between 359 and 361;

create temporary view yesterday_record as
select observed, needs_care, streak_ok from agent_private.care_day_records, pg_temp.local_day
where plant_id = 'eeeeeeee-0000-4000-8000-000000000002' and day = yesterday;

create function pg_temp.check_streak(label text) returns setof text language plpgsql as $$
declare
  overview jsonb := public.care_overview('eeeeeeee-0000-4000-8000-000000000002');
begin
  return next is(overview->>'streak_days', '1', label || ' keeps the one-day streak');
  return next ok(overview #> '{week,5}' @> '{"streak_ok":true,"needs_care":true}'::jsonb,
                 label || ' keeps the gap between the two cold spells in the week');
end $$;

create function pg_temp.fill_gap(source text) returns void language sql as $$
  insert into public.readings (device_id, recorded_at, received_at, boot_id, seq, uptime_ms, temperature_c, clock_source)
  select 'gap-probe', (yesterday + time '14:00') at time zone 'Asia/Seoul',
         (yesterday + 1)::timestamp at time zone 'Asia/Seoul', '11111111', 360, 21600000, 14, source
  from pg_temp.local_day
$$;

select is_empty('select * from pg_temp.yesterday_record', 'on-time readings leave yesterday pending');
select * from pg_temp.check_streak('before backfill');
savepoint pending;

select pg_temp.fill_gap('backfilled');
select is((select count(*) from public.readings where device_id = 'gap-probe' and seq = 360), 1::bigint,
          'the late sample remains available to raw history and rollups');
select ok((select observed and needs_care and streak_ok from pg_temp.yesterday_record),
          'the late sample seals yesterday with the pre-insert readings');
select * from pg_temp.check_streak('backfill before retention');
select public.apply_retention();
select * from pg_temp.check_streak('retention after backfill');

rollback to pending;
select public.apply_retention();
select pg_temp.fill_gap('backfilled');
select * from pg_temp.check_streak('backfill after retention');

rollback to pending;
select pg_temp.fill_gap('ntp');
select ok((select observed and needs_care and streak_ok from pg_temp.yesterday_record),
          'an NTP sample uploaded after local midnight also seals yesterday first');

select * from finish();
rollback;
