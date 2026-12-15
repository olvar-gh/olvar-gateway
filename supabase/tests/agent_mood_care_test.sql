begin;
create extension if not exists pgtap with schema extensions;
set local timezone = 'UTC';
select plan(65);

insert into auth.users (id, email) values
 ('11111111-1111-4111-8111-111111111111', 'mood-a@test.local'),
 ('22222222-2222-4222-8222-222222222222', 'mood-b@test.local');

create temp table cases (name text, tz text, soil int, temp real, humidity real, lux real, expected text, metric text);
insert into cases values
 ('healthy','UTC',1800,23,55,2000,'thriving',null),
 ('dry','UTC',2400,23,55,2000,'thirsty','soil'),
 ('all','UTC',2700,8,20,50,'thirsty','soil'),
 ('chilly','UTC',1800,15,20,50,'too_cold','temperature'),
 ('hot','UTC',1800,34,20,50,'too_warm','temperature'),
 ('dark','UTC',1800,23,20,500,'needs_light','light'),
 ('air','Asia/Seoul',1800,23,34,2000,'uneasy','humidity'),
 ('bright','UTC',1800,23,55,30000,'uneasy','light'),
 ('night','Asia/Seoul',1800,23,55,0,'resting',null),
 ('stale','Asia/Seoul',2700,8,20,50,'offline',null),
 ('lwt','UTC',2400,23,55,2000,'offline',null),
 ('empty','UTC',null,null,null,null,'no_data',null),
 ('unpaired','UTC',null,null,null,null,'no_data',null),
 ('uncal','UTC',2700,23,55,2000,'thriving',null);
insert into public.plants (owner_id, profile_id, nickname, timezone)
select '11111111-1111-4111-8111-111111111111','spathiphyllum',name,tz from cases;
insert into public.plants (id, owner_id, profile_id, nickname, timezone) values
 ('aaaaaaaa-0000-4000-8000-000000000001','11111111-1111-4111-8111-111111111111','spathiphyllum','water','Asia/Seoul'),
 ('aaaaaaaa-0000-4000-8000-000000000002','11111111-1111-4111-8111-111111111111','spathiphyllum','streak','Asia/Seoul');
insert into public.plants (id, owner_id, profile_id, nickname, timezone, created_at) values
 ('bbbbbbbb-0000-4000-8000-000000000001','22222222-2222-4222-8222-222222222222','spathiphyllum','other','UTC','2026-11-01');

insert into public.devices (id, owner_id, plant_id, status, status_changed_at, soil_dry_raw, soil_wet_raw)
select 'mood-'||nickname, owner_id, id, case when nickname = 'lwt' then 'offline' else 'online' end,
       case when nickname = 'lwt' then timestamptz '2026-12-08 12:59:30Z' end,
       case when nickname <> 'uncal' then 3000 end, case when nickname <> 'uncal' then 1000 end
from public.plants where owner_id = '11111111-1111-4111-8111-111111111111' and nickname <> 'unpaired';
update public.plants set created_at = case nickname when 'streak' then timestamptz '2026-12-04 15:00Z' else '2026-11-01' end
 where owner_id = '11111111-1111-4111-8111-111111111111';

insert into public.readings (device_id, recorded_at, boot_id, seq, uptime_ms, temperature_c, humidity_pct, lux, soil_raw)
select 'mood-'||name, timestamptz '2026-12-08 13:00Z' - i * interval '1 min','00000001',i,0,temp,humidity,lux,soil
from cases cross join generate_series(0,10) g(i)
where soil is not null and (name <> 'stale' or i >= 4) and (name <> 'lwt' or i >= 1);
insert into public.readings (device_id, recorded_at, boot_id, seq, uptime_ms, soil_raw, clock_source) values
 ('mood-dry','2026-12-08 12:41Z','00000002',1,0,2400,'backfilled'),
 ('mood-dry','2026-12-08 13:01Z','00000002',2,0,1800,'ntp'),
 ('mood-stale','2026-12-08 13:00Z','00000002',1,0,1800,'unsynced');

set local role service_role;
create temp table tick as select * from public.agent_due_plants('2026-12-08 13:00Z')
  where owner_id = '11111111-1111-4111-8111-111111111111';
reset role;
select is((select count(*) from tick), 16::bigint, 'one row per plant including a first welcome without a device');
select is(t.mood, c.expected, c.name || ' mood and priority') from cases c left join tick t on t.nickname = c.name;
select is_empty($$select name from cases join tick on name = nickname where metric is distinct from mood_metric$$,
                'only affected moods identify their deciding metric');
select is_empty($$select nickname from tick where nullif(headline,'') is null or nullif(detail,'') is null
                  or (mood = 'no_data') <> (mood_since is null)$$, 'complete copy and since for all moods');
select is((select detail from tick where nickname='air'),'Air a bit dry','uneasy reuses status label');
select is((select detail from tick where nickname='stale'),'No readings since 21:56','offline time uses the plant timezone');
select is((select mood_since from tick where nickname='lwt'), '2026-12-08 12:59:30Z'::timestamptz, 'reported offline time');
select is((select mood_since from tick where nickname='stale'), '2026-12-08 12:57Z'::timestamptz, 'first missing minute');
select is((select mood_since from tick where nickname='dry'), '2026-12-08 12:50Z'::timestamptz, 'gap resets since');
select is((select based_on_reading_at from tick where nickname='dry'), '2026-12-08 13:00Z'::timestamptz, 'exclude future readings');
select is((select mood_since from tick where nickname='night'), '2026-12-08 13:00Z'::timestamptz, 'rest starts at quiet boundary');
select is((select local_now from tick where nickname='night'),'2026-12-08 22:00'::timestamp,'Seoul time');
select ok((select in_quiet_hours from tick where nickname='night') and not (select in_quiet_hours from tick where nickname='healthy'),
          'same UTC time, different quiet states');
select ok(agent_private.is_quiet('23:59','22:00','07:00') and agent_private.is_quiet('00:00','22:00','07:00')
          and not agent_private.is_quiet('07:00','22:00','07:00'), 'quiet across midnight, end exclusive');
select ok(not agent_private.is_quiet('12:00','12:00','12:00') and agent_private.is_quiet('12:00','12:00','13:00')
          and not agent_private.is_quiet('13:00','12:00','13:00'), 'equal endpoints disable, daytime window works');

insert into public.chat_messages (plant_id, role, trigger, content, created_at)
select plant_id,'plant','welcome','Hello','2026-12-08 11:00Z' from tick where nickname in ('unpaired','dry');
insert into public.reminders (plant_id, kind, due_at, cancelled_at, sent_at)
select t.plant_id, x.kind, x.due::timestamptz, x.cancelled::timestamptz, x.sent::timestamptz
from tick t cross join (values
 ('watered','2026-12-08 13:00Z',null,null), ('moved','2026-12-08 13:01Z',null,null),
 ('repotted','2026-12-08 12:00Z','2026-12-08 11:00Z',null), ('misted','2026-12-08 11:00Z',null,'2026-12-08 11:00Z')
) x(kind,due,cancelled,sent) where t.nickname='dry';
insert into public.agent_state (plant_id, last_mood, held_needs)
select plant_id,'resting','{thirsty}' from tick where nickname='dry';
select is_empty($$select * from public.agent_due_plants('2026-12-08 13:00Z') where nickname='unpaired'$$,
                'unpaired plant with a welcome is not ticked');
select ok((select has_messages and last_by_trigger = '{"welcome":"2026-12-08T11:00:00+00:00"}'
           and last_mood='resting' and held_needs='{thirsty}' and due_reminder_ids =
           array(select id from public.reminders where plant_id=t.plant_id and kind='watered')
           from public.agent_due_plants('2026-12-08 13:00Z') t where nickname='dry'), 'tick state and pending reminders only');

insert into public.readings (device_id, recorded_at, boot_id, seq, uptime_ms, soil_raw, humidity_pct)
select 'mood-water',timestamptz '2026-12-08 13:00Z' - i * interval '1 hour','00000001',i,0,
       case when i > 4 then 2900 else 2060 - 20*i end, 50+i
from generate_series(0,8) g(i);
insert into public.care_events (plant_id, kind, source, occurred_at, note)
select 'aaaaaaaa-0000-4000-8000-000000000001',kind,'quick_action',ts::timestamptz,note
from (values ('repotted','2026-11-01 00:00Z',null),('fertilised','2026-11-20 00:00Z',null),
             ('moved','2026-12-07 16:00Z',null),('watered','2026-12-08 08:30Z',null),
             ('moved','2026-12-08 09:00Z','Window'),('misted','2026-12-08 14:00Z',null)) e(kind,ts,note);
create temp table care as
select nickname, agent_private.care_overview_at(plant_id,'2026-12-08 13:00Z') as info
from tick where nickname in ('healthy','air','unpaired','uncal','water');
select is((select (info->>'next_water_at')::timestamptz from care where nickname='water'),
          '2026-12-09 01:00Z'::timestamptz, 'post-watering regression reaches low');
select is((select info->>'next_water_hint' from care where nickname='water'),'Tomorrow','local water hint');
select is((select jsonb_path_query_array(info,'$.upcoming[*].reason') from care where nickname='water'),
          '["humidity_low","soil_drying","schedule"]'::jsonb,'falling humidity, water and fertilise sorted by due time');
select is((select (info#>>'{upcoming,2,due_at}')::timestamptz from care where nickname='water'),
          '2026-12-18 00:00Z'::timestamptz,'four weeks from last fertiliser');
select is((select info#>>'{upcoming,0,kind}' from care where nickname='air'),'misted','low humidity prompts misting');
select is((select info->'counts_30d' from care where nickname='water'),
          '{"watered":1,"moved":2,"repotted":0,"fertilised":1,"misted":0}'::jsonb, '30 day counts omit older and future events');
select is((select (info#>>'{last_by_kind,repotted}')::timestamptz from care where nickname='water'),
          '2026-11-01 00:00Z'::timestamptz, 'per-kind latest includes older events');
select is((select info#>>'{last_event,note}' from care where nickname='water'),'Window','latest event at clock');
select is((select info#>'{week,6,care_kinds}' from care where nickname='water'),'["watered","moved"]'::jsonb,
          'local day, distinct kinds, canonical order');
select is_empty($$select nickname from care where nickname <> 'water' and
  (info->>'next_water_at' is not null or info->>'next_water_hint' <> 'Check my soil')$$, 'uncalibrated, flat or absent soil');
select ok((select info->'last_event'='null' and info->>'streak_days'='0' and info->'streak_since'='null'
           and jsonb_array_length(info->'week')=7 and info#>>'{upcoming,0,reason}'='not_logged'
           from care where nickname='unpaired'), 'no device or events, full empty week without an invented streak');

select is((select info#>>'{upcoming,0,hint}' from care where nickname='water'),'Air is getting drier',
          'trend copy does not claim humidity is already low');
select is(agent_private.care_overview_at('aaaaaaaa-0000-4000-8000-000000000001','2026-12-08 13:04Z')->>'next_water_at',
          null::text, 'no stale water forecast');
update public.plants set threshold_overrides='{"soil_pct":{"low":46,"ok_low":46}}' where nickname='water';
select is(agent_private.care_overview_at('aaaaaaaa-0000-4000-8000-000000000001','2026-12-08 13:00Z')->>'next_water_hint',
          'Today', 'overridden threshold reached before local midnight');
update public.readings set soil_raw=1800+seq*20 where device_id='mood-water';
select is(agent_private.care_overview_at('aaaaaaaa-0000-4000-8000-000000000001','2026-12-08 13:00Z')->>'next_water_at',
          null::text, 'rising soil has no drying forecast');

insert into public.readings (device_id, recorded_at, received_at, boot_id, seq, uptime_ms, soil_raw)
select 'mood-streak', ts at time zone 'Asia/Seoul', ts at time zone 'Asia/Seoul',
       '00000001',row_number() over (order by ts),0,2500
from generate_series(timestamp '2026-12-07 08:00',timestamp '2026-12-08 21:59', interval '1 minute') ts;
insert into public.readings (device_id, recorded_at, received_at, boot_id, seq, uptime_ms, soil_raw)
select 'mood-streak', ts, ts, '00000002', i, 0, 1800
from (values (timestamptz '2026-12-03 23:00Z',1), ('2026-12-04 23:00Z',2),
             ('2026-12-05 23:00Z',3), ('2026-12-08 23:00Z',4)) t(ts,i);
create temp table milestones as
select local_at, agent_private.care_overview_at('aaaaaaaa-0000-4000-8000-000000000002',
              local_at::timestamp at time zone 'Asia/Seoul') as info
from unnest(array['2026-12-07 08:59','2026-12-07 09:00','2026-12-07 19:59',
                  '2026-12-07 20:00','2026-12-08 22:10','2026-12-09 08:00','2026-12-10 12:00']) t(local_at);
select is((select mood_since from public.agent_due_plants('2026-12-08 12:59Z') where nickname='streak'),
          '2026-12-06 23:00Z'::timestamptz,'since can reach beyond a day and across quiet hours');
select is((select info#>>'{week,6,needs_care}' from milestones where local_at='2026-12-07 08:59'),'false','59 minutes');
select is((select info#>>'{week,6,needs_care}' from milestones where local_at='2026-12-07 09:00'),'true','one hour');
select ok((select info->>'streak_days'='3' and info->>'streak_since'='2026-12-05' from milestones
           where local_at='2026-12-07 19:59'), '11h59 unbroken, starts on creation date');
select ok((select info->>'streak_days'='0' and info->'streak_since'='null' from milestones
           where local_at='2026-12-07 20:00'), '12h breaks the day');
select ok((select info#>>'{week,5,streak_ok}'='false' and info#>>'{week,6,streak_ok}'='false'
           and info->>'streak_days'='0' from milestones where local_at='2026-12-08 22:10'),
           'neglected time crosses local midnight and breaks both days');
select ok((select info->>'streak_days'='1' and info->>'streak_since'='2026-12-09'
           and info#>>'{week,0,date}'='2026-12-03' and info#>>'{week,6,is_today}'='true'
           from milestones where local_at='2026-12-09 08:00'), 'Wednesday restarts, oldest day first');
select is((select info->>'streak_days' from milestones where local_at='2026-12-10 12:00'),'1',
          'a fully offline day neither extends nor breaks a streak');
insert into public.plants (id, owner_id, profile_id, nickname, timezone) values
 ('bbbbbbbb-0000-4000-8000-000000000002','22222222-2222-4222-8222-222222222222','spathiphyllum','outage','Asia/Seoul');
insert into public.devices (id, owner_id, plant_id, status, soil_dry_raw, soil_wet_raw) values
 ('mood-outage','22222222-2222-4222-8222-222222222222','bbbbbbbb-0000-4000-8000-000000000002','online',3000,1000);
update public.plants set created_at = timestamptz '2026-12-04 15:00Z' where nickname = 'outage';
insert into public.readings (device_id, recorded_at, received_at, boot_id, seq, uptime_ms, temperature_c,
                             humidity_pct, lux, soil_raw, clock_source)
select 'mood-outage', recorded_at, received_at, boot_id, seq, uptime_ms, temperature_c, humidity_pct, lux,
       soil_raw, clock_source
from public.readings where device_id='mood-streak'
 and recorded_at not between '2026-12-07 04:00Z' and '2026-12-07 04:05Z';
select is(agent_private.care_overview_at('bbbbbbbb-0000-4000-8000-000000000002','2026-12-07 12:00Z')->>'streak_days',
          '3','an outage splits the need into two shorter episodes');

insert into agent_private.care_day_records
select p.id, c.* from public.plants p
cross join lateral agent_private.care_days(p.id,p.created_at,p.timezone,'2026-12-07 15:05Z') c
where p.id='bbbbbbbb-0000-4000-8000-000000000002' and c.day between '2026-12-05' and '2026-12-07';
select is(agent_private.care_overview_at('bbbbbbbb-0000-4000-8000-000000000002','2026-12-07 16:05Z')->>'streak_days',
          '4','the live day follows three archived days at 11h59 of continuous need');
select is(agent_private.care_overview_at('bbbbbbbb-0000-4000-8000-000000000002','2026-12-07 16:06Z')->>'streak_days',
          '0','the 12 hour episode crosses from the archived day into the live day');

select ok((select last_care_at='2026-12-08 09:00Z'::timestamptz from public.agent_due_plants('2026-12-08 13:00Z')
           where nickname='water'), 'tick excludes future care events');
select ok((select 'security_invoker=true'=any(reloptions) from pg_class where oid='public.plant_mood_v'::regclass),
          'mood view invokes as caller');
select ok(not has_table_privilege('anon','public.plant_mood_v','select')
          and not has_function_privilege('anon','public.care_overview(uuid)','execute')
          and not has_function_privilege('anon','public.agent_due_plants(timestamptz)','execute'), 'no anonymous access');
select ok(not has_function_privilege('authenticated','public.agent_due_plants(timestamptz)','execute'),
          'only the service may list tick inputs');
select ok((select bool_and(provolatile='s' and not prosecdef) from pg_proc
           where pronamespace='agent_private'::regnamespace or proname in ('care_overview','agent_due_plants')),
          'all helpers stable, no definer reads');
insert into public.readings (device_id, recorded_at, boot_id, seq, uptime_ms, soil_raw)
select 'mood-dry',now()-i*interval '1 minute','00000003',i,0,2400 from generate_series(0,12) g(i);
set local role authenticated;
set local request.jwt.claims = '{"sub":"11111111-1111-4111-8111-111111111111","role":"authenticated"}';
select is((select count(*) from public.plant_mood_v),16::bigint,'only owner plants');
select ok((select m.mood='thirsty' and m.based_on_reading_at=now() and m.computed_at=now()
           from public.plant_mood_v m join public.plants p on p.id=m.plant_id where p.nickname='dry'),
          'live mood reads the latest status');
select is(public.care_overview('aaaaaaaa-0000-4000-8000-000000000001')->>'timezone','Asia/Seoul','owner reads care');
select throws_ok($$select public.care_overview('bbbbbbbb-0000-4000-8000-000000000001')$$,
                 'P0002','plant_not_found','non-owner cannot read care');
reset role;
select * from finish();
rollback;
