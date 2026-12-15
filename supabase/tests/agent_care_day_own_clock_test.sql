begin;
create extension if not exists pgtap with schema extensions;
set local timezone = 'UTC';
select plan(68);

insert into auth.users (id, email) values ('88888888-8888-4888-8888-888888888888', 'clock@test.local');
insert into public.plants (id, owner_id, profile_id, nickname, timezone) values
  ('eeeeeeee-0000-4000-8000-000000000003','88888888-8888-4888-8888-888888888888','spathiphyllum','clock','UTC');

create view pg_temp.care_locks_held as
select count(*)::integer as held from pg_locks
where pid = pg_backend_pid() and locktype = 'advisory' and classid = 0 and objid in (727001, 727002) and granted;

create function pg_temp.report_status(new_status text, changed_at timestamptz) returns void language sql as $$
  insert into public.devices (id, status, status_changed_at) values ('probe', new_status, changed_at)
  on conflict (id) do update set status = excluded.status, status_changed_at = excluded.status_changed_at
$$;

create view pg_temp.saved as
select * from agent_private.care_day_records where plant_id = 'eeeeeeee-0000-4000-8000-000000000003';

create function pg_temp.start() returns void language sql as $$
  insert into public.devices (id, owner_id, plant_id, status, soil_dry_raw, soil_wet_raw) values
    ('probe','88888888-8888-4888-8888-888888888888','eeeeeeee-0000-4000-8000-000000000003','online',3000,1000);
  update public.plants set created_at = current_date - 1 where nickname = 'clock'
$$;

create function pg_temp.add_reading(at_time timestamptz, celsius real, arrived timestamptz default null)
returns void language sql as $$
  insert into public.readings (device_id, recorded_at, received_at, boot_id, seq, uptime_ms, temperature_c,
                               humidity_pct, lux, soil_raw)
  values ('probe', at_time, coalesce(arrived, at_time), 'abcd1234',
          extract(epoch from at_time - (current_date - 3))::integer, 0, celsius, 50, 1400, 2000)
$$;

create function pg_temp.cold(first_at timestamptz, last_at timestamptz) returns void language sql as $$
  select pg_temp.add_reading(ts, 14) from generate_series(first_at, last_at, interval '1 minute') ts
$$;

create function pg_temp.preview(local_time time) returns jsonb language sql as $$
  select jsonb_build_object('observed', c.observed, 'needs_care', c.needs_care, 'streak_ok', c.streak_ok,
                            'week_needs_care', (o #>> '{week,5,needs_care}')::boolean,
                            'week_streak_ok', (o #>> '{week,5,streak_ok}')::boolean,
                            'streak_days', (o->>'streak_days')::integer)
  from public.plants p
  cross join lateral agent_private.care_overview_at(p.id, current_date + local_time) o
  cross join lateral agent_private.care_days(p.id, p.created_at, p.timezone, current_date + local_time) c
  where p.nickname = 'clock' and c.day = current_date - 1
$$;

create function pg_temp.expect_yesterday(label text, flags jsonb, streaks integer[]) returns setof text
language plpgsql as $$
declare
  clocks time[] := array[time '00:00:05', time '00:01:05', time '03:30'];
begin
  for i in 1 .. 3 loop
    return next is(pg_temp.preview(clocks[i]),
                   flags || jsonb_build_object('week_needs_care', flags->'needs_care',
                                               'week_streak_ok', flags->'streak_ok', 'streak_days', streaks[i]),
                   format('%s, previewed at %s', label, clocks[i]));
  end loop;
end $$;

create function pg_temp.expect_saved(label text, flags jsonb) returns setof text language sql as $$
  select is((select jsonb_build_object('observed', observed, 'needs_care', needs_care, 'streak_ok', streak_ok)
             from pg_temp.saved where day = current_date - 1), flags, label || ', saved')
$$;

create view pg_temp.neglected as select '{"observed":true,"needs_care":true,"streak_ok":false}'::jsonb as flags;
create view pg_temp.cared_for as select '{"observed":true,"needs_care":true,"streak_ok":true}'::jsonb as flags;

savepoint fresh;
select is((select held from pg_temp.care_locks_held), 0, 'no care lock is held before the sensor reports');
select pg_temp.report_status('online', now());
select is((select held from pg_temp.care_locks_held), 0, 'the status upsert of a new sensor takes no care lock');
alter table public.devices disable trigger user;
update public.devices set owner_id = '88888888-8888-4888-8888-888888888888',
       plant_id = 'eeeeeeee-0000-4000-8000-000000000003', soil_dry_raw = 3000, soil_wet_raw = 1000
 where id = 'probe';
alter table public.devices enable trigger user;
alter table public.plants disable trigger user;
update public.plants set created_at = current_date - 2 where nickname = 'clock';
alter table public.plants enable trigger user;
select pg_temp.report_status('offline', now());
select pg_temp.report_status('online', now());
select ok((select held from pg_temp.care_locks_held) = 0 and not exists (select 1 from pg_temp.saved),
          'the status upsert of a linked sensor with pending days takes no care lock and seals nothing');
savepoint relink;
update public.devices set plant_id = null where id = 'probe';
select ok((select held from pg_temp.care_locks_held) = 2 and exists (select 1 from pg_temp.saved),
          'unlinking the same sensor takes both care locks and seals, so the lock check above is meaningful');
rollback to relink;
insert into public.devices (id, owner_id, plant_id, status) values
  ('second','88888888-8888-4888-8888-888888888888',null,'online');
select is((select held from pg_temp.care_locks_held), 0, 'inserting an unlinked device takes no care lock');
rollback to fresh;

select pg_temp.start();
select pg_temp.cold(current_date - 1 + time '11:59:30', current_date - 1 + time '23:57:30');
select is((select count(*)::integer from public.readings where device_id = 'probe'), 719,
          'the midnight timeline has 719 on-time cold samples');
savepoint midnight;
select * from pg_temp.expect_yesterday('a cold run ending 150 s before midnight holds until midnight and breaks the day',
                                       (select flags from pg_temp.neglected), array[0, 0, 0]);
select public.apply_retention();
select * from pg_temp.expect_saved('retention after the previews agrees with them',
                                   (select flags from pg_temp.neglected));
select * from pg_temp.expect_yesterday('the midnight timeline after retention', (select flags from pg_temp.neglected),
                                       array[0, 0, 0]);
rollback to midnight;

select pg_temp.add_reading(current_date + time '00:00:45', 23, current_date + time '09:00');
select * from pg_temp.expect_yesterday('a reading after midnight that arrives later leaves the day unchanged',
                                       (select flags from pg_temp.neglected), array[0, 1, 1]);
select is_empty('select * from pg_temp.saved', 'a reading recorded after midnight seals nothing');
select public.apply_retention();
select * from pg_temp.expect_saved('retention after the after-midnight reading',
                                   (select flags from pg_temp.neglected));
rollback to midnight;

select public.apply_retention();
select pg_temp.add_reading(current_date + time '00:00:45', 23, current_date + time '09:00');
select * from pg_temp.expect_saved('the after-midnight reading arriving after retention',
                                   (select flags from pg_temp.neglected));
select * from pg_temp.expect_yesterday('the after-midnight reading arriving after retention',
                                       (select flags from pg_temp.neglected), array[0, 1, 1]);
rollback to fresh;

select pg_temp.start();
select pg_temp.cold(current_date - 1 + time '11:58:58', current_date - 1 + time '23:56:58');
select * from pg_temp.expect_yesterday('a cold run ending 182 s before midnight holds one minute and stays under 12 hours',
                                       (select flags from pg_temp.cared_for), array[1, 1, 1]);
select public.apply_retention();
select * from pg_temp.expect_saved('retention at the other side of the 180 second edge',
                                   (select flags from pg_temp.cared_for));
rollback to fresh;

select pg_temp.start();
select pg_temp.cold(current_date - 1 + time '11:59:00', current_date - 1 + time '23:57:00');
select * from pg_temp.expect_yesterday('a sample exactly 180 seconds before midnight holds until midnight',
                                       (select flags from pg_temp.neglected), array[0, 0, 0]);
select public.apply_retention();
select * from pg_temp.expect_saved('retention at exactly 180 seconds', (select flags from pg_temp.neglected));
rollback to fresh;

select pg_temp.start();
select pg_temp.cold(current_date - 1 + time '06:00', current_date - 1 + time '17:58');
select pg_temp.add_reading(current_date - 1 + time '17:59:15', 14);
select pg_temp.report_status('offline', current_date - 1 + time '17:59:30');
savepoint offline;
select is(array(
  select agent_private.care_overview_at('eeeeeeee-0000-4000-8000-000000000003', at_time) #>> path
  from (values (current_date - 1 + time '23:59:59', '{week,6,streak_ok}'::text[]),
               (current_date + time '00:00:00', '{week,5,streak_ok}'::text[])) as clocks(at_time, path)
  order by at_time
), array['true','false'], 'the offline cutoff applies through the live day and stops at its exact end');
select * from pg_temp.expect_yesterday('the status cutoff is not used for a finished day while offline',
                                       (select flags from pg_temp.neglected), array[0, 0, 0]);
select public.apply_retention();
select pg_temp.report_status('online', current_date);
select * from pg_temp.expect_saved('retention then reconnect', (select flags from pg_temp.neglected));
select * from pg_temp.expect_yesterday('retention then reconnect', (select flags from pg_temp.neglected),
                                       array[0, 0, 0]);
rollback to offline;
select pg_temp.report_status('online', current_date);
select * from pg_temp.expect_yesterday('reconnect before retention', (select flags from pg_temp.neglected),
                                       array[0, 0, 0]);
select public.apply_retention();
select * from pg_temp.expect_saved('reconnect then retention', (select flags from pg_temp.neglected));
select * from pg_temp.expect_yesterday('reconnect then retention', (select flags from pg_temp.neglected),
                                       array[0, 0, 0]);
rollback to fresh;

select pg_temp.start();
select pg_temp.cold(current_date - 1 + time '06:00', current_date - 1 + time '18:30');
savepoint inputs;
select is_empty('select * from pg_temp.saved', 'yesterday is pending before each input change');

update public.readings set temperature_c = 23 where device_id = 'probe';
select * from pg_temp.expect_saved('updating reading values seals the day with the values it had',
                                   (select flags from pg_temp.neglected));
rollback to inputs;

set local role service_role;
update public.readings set soil_raw = 2800 where device_id = 'probe' and recorded_at = current_date - 1 + time '12:00';
reset role;
select * from pg_temp.expect_saved('editing soil_raw seals the day first', (select flags from pg_temp.neglected));
rollback to inputs;

set local role service_role;
update public.readings set lux = 0 where device_id = 'probe' and recorded_at = current_date - 1 + time '12:00';
reset role;
select * from pg_temp.expect_saved('editing lux seals the day first', (select flags from pg_temp.neglected));
rollback to inputs;

set local role service_role;
update public.readings set humidity_pct = 30 where device_id = 'probe' and recorded_at = current_date - 1 + time '12:00';
reset role;
select * from pg_temp.expect_saved('editing humidity_pct seals the day first', (select flags from pg_temp.neglected));
rollback to inputs;

insert into public.plants (id, owner_id, profile_id, nickname, timezone) values
  ('eeeeeeee-0000-4000-8000-000000000004','88888888-8888-4888-8888-888888888888','spathiphyllum','recipient','UTC');
insert into public.devices (id, owner_id, plant_id, status) values
  ('recipient','88888888-8888-4888-8888-888888888888','eeeeeeee-0000-4000-8000-000000000004','online');
update public.plants set created_at = current_date - 1 where nickname = 'recipient';
set local role service_role;
update public.readings set device_id = 'recipient' where device_id = 'probe';
reset role;
select * from pg_temp.expect_saved('moving readings preserves the original plant day', (select flags from pg_temp.neglected));
select ok((select not observed and not needs_care and streak_ok from agent_private.care_day_records
           where plant_id = 'eeeeeeee-0000-4000-8000-000000000004' and day = current_date - 1),
          'changing device_id preserves the receiving plant day before its first reading arrives');
rollback to inputs;

select pg_temp.add_reading(current_date, 23);
set local role service_role;
update public.readings set recorded_at = current_date - 1 + time '19:00'
 where device_id = 'probe' and recorded_at = current_date;
reset role;
select * from pg_temp.expect_saved('moving a current reading into yesterday seals yesterday first',
                                   (select flags from pg_temp.neglected));
rollback to inputs;

update public.readings set clock_source = 'unsynced' where device_id = 'probe';
select * from pg_temp.expect_saved('changing the clock source of readings seals the day first',
                                   (select flags from pg_temp.neglected));
rollback to inputs;

update public.readings set recorded_at = recorded_at + interval '2 days' where device_id = 'probe';
select * from pg_temp.expect_saved('moving readings out of the day seals it first', (select flags from pg_temp.neglected));
rollback to inputs;

delete from public.readings where device_id = 'probe' and recorded_at > current_date - 1 + time '17:00';
select * from pg_temp.expect_saved('deleting readings seals the day first', (select flags from pg_temp.neglected));
rollback to inputs;

truncate public.readings;
select * from pg_temp.expect_saved('truncating readings seals the day first', (select flags from pg_temp.neglected));
rollback to inputs;

update public.plants set created_at = now() where nickname = 'clock';
select * from pg_temp.expect_saved('moving the creation date seals the day first', (select flags from pg_temp.neglected));
select is(pg_temp.preview(time '03:30')->>'streak_ok', 'false', 'the saved day still shows after the creation date moves');
rollback to inputs;

update public.readings set received_at = received_at + interval '1 day' where device_id = 'probe';
select is_empty('select * from pg_temp.saved', 'changing only the arrival time of readings seals nothing');
rollback to inputs;

select throws_ok($$update public.devices set id = 'renamed' where id = 'probe'$$, '23503', null,
                 'a sensor with readings cannot change the id its readings point to');
select throws_ok($$update public.plants set id = 'eeeeeeee-0000-4000-8000-000000000005' where nickname = 'clock'$$,
                 '23503', null, 'a linked plant cannot change the id its sensor points to');
select throws_ok($$update public.plant_profiles set id = 'renamed' where id = 'spathiphyllum'$$,
                 '23503', null, 'a preset in use cannot change the id its plants point to');
rollback to inputs;

create temporary table before_change as select pg_temp.preview(time '03:30') as preview;
update public.agent_settings set quiet_start = '20:00', quiet_end = '09:00'
 where plant_id = 'eeeeeeee-0000-4000-8000-000000000003';
select ok(pg_temp.preview(time '03:30') = (select preview from before_change) and not exists (select 1 from pg_temp.saved),
          'quiet hours are not an input of a finished day');
insert into public.care_events (plant_id, kind, occurred_at, source) values
  ('eeeeeeee-0000-4000-8000-000000000003', 'watered', current_date - 1 + time '12:00', 'quick_action');
select ok(pg_temp.preview(time '03:30') = (select preview from before_change) and not exists (select 1 from pg_temp.saved),
          'care events are not an input of a finished day record');
rollback to inputs;

select ok((select count(*) = 0 from pg_trigger t
           where t.tgrelid = 'public.devices'::regclass and not t.tgisinternal
             and (t.tgtype & 1) = 0 and (t.tgtype & 4) <> 0),
          'no statement-level trigger on devices runs for an insert');
select ok((select bool_and(pg_get_triggerdef(t.oid) ~ 'WHEN \(\(new\.plant_id IS NOT NULL\)\)') from pg_trigger t
           where t.tgrelid = 'public.devices'::regclass and not t.tgisinternal
             and (t.tgtype & 1) <> 0 and (t.tgtype & 4) <> 0 and t.tgname like '%seal%'),
          'row-level sealing on a device insert runs only when the row names a plant');
select ok(not exists (select 1 from pg_trigger t join pg_attribute a on a.attrelid = t.tgrelid and a.attnum = any(t.tgattr::int2[])
                      where t.tgrelid = 'public.devices'::regclass and a.attname in ('status', 'status_changed_at')),
          'no trigger watches the device status columns');

select * from finish();
rollback;
