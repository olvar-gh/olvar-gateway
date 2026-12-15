begin;
create extension if not exists pgtap with schema extensions;
set local timezone = 'UTC';
select plan(29);

create view pg_temp.care_locks_held as
select count(*)::integer as held from pg_locks
where pid = pg_backend_pid() and locktype = 'advisory' and classid = 0 and objid in (727001, 727002) and granted;

insert into auth.users (id, email) values
  ('99999999-9999-4999-8999-999999999991', 'backlog@test.local'),
  ('99999999-9999-4999-8999-999999999992', 'owner@test.local'),
  ('99999999-9999-4999-8999-999999999993', 'heir@test.local');
insert into public.plants (id, owner_id, profile_id, nickname, timezone) values
  ('eeeeeeee-0000-4000-8000-000000000011','99999999-9999-4999-8999-999999999991','spathiphyllum','backlog','UTC'),
  ('eeeeeeee-0000-4000-8000-000000000012','99999999-9999-4999-8999-999999999991','spathiphyllum','bare','UTC'),
  ('eeeeeeee-0000-4000-8000-000000000013','99999999-9999-4999-8999-999999999992','spathiphyllum','owned','UTC');

create function pg_temp.cold_yesterday() returns void language sql as $$
  insert into public.readings (device_id, recorded_at, received_at, boot_id, seq, uptime_ms, temperature_c,
                               humidity_pct, lux, soil_raw)
  select 'owned-probe', ts, ts, 'abcd1234', i, 0, 14, 50, 1400, 2000
  from generate_series(0, 750) i
  cross join lateral (select current_date - 1 + time '06:00' + i * interval '1 minute' as ts) t
$$;

create function pg_temp.as_owner(owner uuid, plant uuid) returns jsonb language plpgsql as $$
declare
  overview jsonb;
begin
  perform pg_catalog.set_config('request.jwt.claims',
    jsonb_build_object('sub', owner, 'role', 'authenticated')::text, true);
  set local role authenticated;
  overview := public.care_overview(plant);
  reset role;
  return overview;
end $$;

create function pg_temp.owned_yesterday(owner uuid default '99999999-9999-4999-8999-999999999992') returns jsonb
language sql as $$
  select pg_temp.as_owner(owner, 'eeeeeeee-0000-4000-8000-000000000013') #> '{week,5}'
$$;

create view pg_temp.saved as
select p.nickname, r.* from agent_private.care_day_records r join public.plants p on p.id = r.plant_id;

savepoint locks;
select is((select held from pg_temp.care_locks_held), 0, 'no care lock is held at the start');
insert into public.devices (id, owner_id, status) values
  ('owned-probe','99999999-9999-4999-8999-999999999992','online');
alter table public.devices disable trigger user;
update public.devices set plant_id = 'eeeeeeee-0000-4000-8000-000000000013' where id = 'owned-probe';
alter table public.devices enable trigger user;
alter table public.plants disable trigger user;
update public.plants set created_at = current_date - 1 where nickname = 'owned';
alter table public.plants enable trigger user;
select pg_temp.cold_yesterday();
insert into public.devices (id, fw, last_seen_at, climate_sensor, status, status_changed_at)
values ('owned-probe', '1.2.0', now(), 'sht31', 'offline', now())
on conflict (id) do update set fw = excluded.fw, last_seen_at = excluded.last_seen_at,
  climate_sensor = excluded.climate_sensor, status = excluded.status, status_changed_at = excluded.status_changed_at;
select ok((select held from pg_temp.care_locks_held) = 0 and not exists (select 1 from pg_temp.saved),
          'the uploader upsert of a linked sensor with a pending day names no owner, takes no care lock, seals nothing');
update public.devices set owner_id = owner_id where false;
select ok(exists (
  select from pg_locks where pid = pg_backend_pid() and locktype = 'advisory'
    and classid = 0 and objid = 727001 and objsubid = 1 and mode = 'ExclusiveLock' and granted
), 'a device owner change takes the retention lock at statement start, before any row is touched');
rollback to locks;
update public.plants set owner_id = owner_id where false;
select is((select held from pg_temp.care_locks_held), 2, 'a plant owner change takes both care locks at statement start');
rollback to locks;

insert into public.devices (id, owner_id, plant_id, status) values
  ('backlog-probe','99999999-9999-4999-8999-999999999991','eeeeeeee-0000-4000-8000-000000000011','online'),
  ('owned-probe','99999999-9999-4999-8999-999999999992','eeeeeeee-0000-4000-8000-000000000013','online');
update public.plants set created_at = now() - interval '90 days' where nickname = 'backlog';
update public.plants set created_at = current_date - 3 where nickname = 'bare';
update public.plants set created_at = current_date - 1 where nickname = 'owned';
select is_empty($$select * from pg_temp.saved$$, 'moving the creation dates back saves nothing while every day is new');
select pg_temp.cold_yesterday();
create temporary table owned_before as select pg_temp.owned_yesterday() as day;
savepoint owner_timeline;
select ok((select (day->>'needs_care')::boolean and not (day->>'streak_ok')::boolean from owned_before),
          'the cold day is pending and breaks the streak in the owner preview');
select is_empty($$select * from pg_temp.saved where nickname = 'owned'$$, 'yesterday is not saved yet');

set local role service_role;
update public.devices set owner_id = null where id = 'owned-probe';
reset role;
select is(pg_temp.owned_yesterday(), (select day from owned_before),
          'clearing the device owner seals the day first, so the owner preview keeps it');
select ok((select needs_care and not streak_ok from pg_temp.saved where nickname = 'owned' and day = current_date - 1),
          'the saved day is the one the owner saw');
set local role service_role;
select lives_ok('select public.apply_retention()', 'the service role can run retention for the recovery procedure');
reset role;
select is(pg_temp.owned_yesterday(), (select day from owned_before), 'retention leaves the owner preview unchanged');
select public.apply_retention();
select is(pg_temp.owned_yesterday(), (select day from owned_before), 'retention as postgres agrees as well');
rollback to owner_timeline;

update public.devices set owner_id = '99999999-9999-4999-8999-999999999993' where id = 'owned-probe';
select is(pg_temp.owned_yesterday(), (select day from owned_before),
          'moving the device to another owner seals the day first');
rollback to owner_timeline;

update public.plants set owner_id = '99999999-9999-4999-8999-999999999993' where nickname = 'owned';
select ok((select needs_care and not streak_ok from pg_temp.saved where nickname = 'owned' and day = current_date - 1),
          'moving the plant to another owner seals the day first');
select is(pg_temp.owned_yesterday('99999999-9999-4999-8999-999999999993'), (select day from owned_before),
          'the new owner sees the day the old owner saw although the sensor is not theirs');
rollback to owner_timeline;

update public.devices set soil_dry_raw = soil_dry_raw where id = 'owned-probe';
select is_empty($$select * from pg_temp.saved where nickname = 'owned'$$,
                'an update that changes no input seals nothing');
rollback to owner_timeline;

select lives_ok($$delete from public.plants where nickname = 'owned'$$,
                'deleting a plant with a linked sensor and a pending day succeeds');
select ok(not exists (select 1 from pg_temp.saved where nickname = 'owned')
          and (select plant_id is null and owner_id is not null from public.devices where id = 'owned-probe'),
          'the plant and its days are gone and the sensor stays with its owner');
rollback to owner_timeline;
select lives_ok($$delete from auth.users where id = '99999999-9999-4999-8999-999999999992'$$,
                'deleting the owner account with a linked sensor and a pending day succeeds');
select ok(not exists (select 1 from agent_private.care_day_records
                      where plant_id = 'eeeeeeee-0000-4000-8000-000000000013')
          and (select plant_id is null and owner_id is null from public.devices where id = 'owned-probe'),
          'deleting the owner removes the plant, its days and the sensor ownership');
rollback to owner_timeline;

insert into public.readings (device_id, recorded_at, received_at, boot_id, seq, uptime_ms, temperature_c,
                             humidity_pct, lux, soil_raw)
select 'backlog-probe', ts, ts, 'abcd1234', i, 0, case when i < 86400 then 14 else 21 end, 50, 1400, 2000
from generate_series(0, 129599) i
cross join lateral (select now() - interval '90 days' + i * interval '1 minute' as ts) t;
select is((select count(*)::integer from public.readings where device_id = 'backlog-probe'), 129600,
          'the backlog plant has one-minute readings for the whole 90 day raw retention window');
insert into public.readings (device_id, recorded_at, received_at, boot_id, seq, uptime_ms, temperature_c)
values ('owned-probe', current_date - 91, current_date - 91, 'abcd1234', 751, 0, 21);
select is_empty($$select * from pg_temp.saved where nickname in ('backlog', 'bare')$$,
                'no day of the backlog is saved before the upgrade');
create temporary table backlog_before as
select agent_private.care_overview_at('eeeeeeee-0000-4000-8000-000000000011', now()) as overview;

select agent_cron.save_care_day_backlog();
select ok(exists (select from public.readings where device_id = 'owned-probe' and recorded_at = current_date - 91),
          'the upgrade saves pending days without purging readings past the retention cutoff');
select is((select count(*)::integer from pg_temp.saved where nickname = 'backlog'), 90,
          'the upgrade statement saves every finished day of the plant with readings');
select is((select count(*)::integer from pg_temp.saved where nickname = 'bare' and not observed), 3,
          'the upgrade statement also saves the days of a plant without a sensor');

set local statement_timeout = '8s';
select performs_ok($$select pg_temp.as_owner('99999999-9999-4999-8999-999999999991',
                                             'eeeeeeee-0000-4000-8000-000000000011')$$,
                   2000, 'the owner care overview after the upgrade finishes well inside the 8 s client timeout');
create temporary table backlog_after as
select pg_temp.as_owner('99999999-9999-4999-8999-999999999991', 'eeeeeeee-0000-4000-8000-000000000011') as overview;
reset statement_timeout;
select is((select overview->'week' from backlog_after), (select overview->'week' from backlog_before),
          'the owner sees the same week as before the upgrade');
select ok((select (a.overview->>'streak_days')::integer = (b.overview->>'streak_days')::integer
                  and (a.overview->>'streak_days')::integer between 28 and 31
           from backlog_after a, backlog_before b),
          'the owner sees the same streak of the warm month as before the upgrade');

select lives_ok('select agent_cron.save_care_day_backlog()', 'running the upgrade statement again is a no-op');

select * from finish();
rollback;
