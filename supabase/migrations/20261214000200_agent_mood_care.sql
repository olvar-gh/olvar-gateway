create schema agent_private;
revoke all on schema agent_private from public, anon;
grant usage on schema agent_private to authenticated, service_role;

do $migration$
declare
  query text;
  original_path text := current_setting('search_path');
begin
  perform set_config('search_path', '', true);
  query := pg_get_viewdef('public.plant_status_v'::regclass);
  if regexp_count(query, 'now\(\)') <> 1 then
    raise exception 'Expected a single clock in plant_status_v';
  end if;
  execute format('create function agent_private.status_at(p_now timestamptz)
    returns setof public.plant_status_v language sql stable security invoker set search_path = '''' as %L',
    replace(query, 'now()', 'p_now'));
  perform set_config('search_path', original_path, true);
end $migration$;

create function agent_private.is_quiet(t time, start_at time, end_at time) returns boolean
  language sql stable security invoker set search_path = '' as $$
  select case when start_at > end_at then t >= start_at or t < end_at
              else t >= start_at and t < end_at end
$$;

create function agent_private.median(samples real[]) returns double precision
  language sql stable security invoker set search_path = '' as $$
  select percentile_cont(0.5) within group (order by v) from unnest(samples) as u(v)
$$;

create function agent_private.history(p_plant_id uuid, p_from timestamptz, p_now timestamptz,
                                      p_care_only boolean)
  returns table (started_at timestamptz, ended_at timestamptz, mood text)
  language plpgsql stable security invoker set search_path = '' set enable_nestloop = off as $$
declare
  dev public.devices;
  tz text;
  th jsonb;
  cutoff timestamptz := p_now;
begin
  select d.* into dev from public.devices d where d.plant_id = p_plant_id;
  if not found then return; end if;
  select p.timezone, public.effective_thresholds(p.id) into tz, th
    from public.plants p where p.id = p_plant_id;
  if dev.status = 'offline' and dev.status_changed_at <= p_now then
    cutoff := dev.status_changed_at;
  end if;
  return query
  with samples as (
    select r.recorded_at as ts, r.temperature_c as temp, r.humidity_pct as hum,
           public.soil_pct(r.soil_raw, dev.soil_dry_raw, dev.soil_wet_raw) as soil,
           case when extract(hour from r.recorded_at at time zone tz) between 8 and 17 then r.lux end as day_lux,
           r.lux, date_bin('10 minutes', r.recorded_at, timestamptz '2000-01-01 00:00Z') as bin
    from public.readings r
    where r.device_id = dev.id and r.clock_source in ('ntp','backfilled')
      and r.recorded_at between p_from - interval '48 hours' and cutoff
  ), bins as (
    select bin, percentile_cont(0.5) within group (order by lux) as med,
           array_agg(ts order by ts) as times, array_agg(lux order by ts) as levels, max(lux) as brightest
    from samples group by bin
  ), light as materialized (
    select b.bin, old.times, old.levels, old.brightest,
           max(b.med) over (order by b.bin range between interval '23 hours 50 minutes' preceding
                                                    and interval '10 minutes' preceding) as peak
    from bins b left join bins old on old.bin = b.bin - interval '24 hours'
  ), windows as (
    select ts, bin, lead(ts, 1, cutoff) over (order by ts) as next_ts,
           array_agg(soil) over w10 as soils, array_agg(temp) over w30 as temps,
           case when not p_care_only then array_agg(hum) over w30 end as humidities,
           sum(coalesce(day_lux,0)::numeric) over w24 / nullif(count(day_lux) over w24,0) as daylight,
           array_agg(lux) over (partition by bin order by ts) as bucket,
           max(ts) filter (where hum is not null) over w as hum_at,
           max(ts) filter (where soil is not null) over w as soil_at,
           max(ts) filter (where hum <= (th #>> '{humidity_pct,high}')::float8) over w as hum_ok,
           max(ts) filter (where soil <= (th #>> '{soil_pct,high}')::float8) over w as soil_ok
    from samples
    window w as (order by ts),
           w10 as (order by ts range between interval '10 minutes -1 microsecond' preceding and current row),
           w30 as (order by ts range between interval '30 minutes -1 microsecond' preceding and current row),
           w24 as (order by ts range between interval '24 hours -1 microsecond' preceding and current row)
  ), gaps as (
    select w.*, lag(hum_at) over (order by ts) as prev_hum, lag(soil_at) over (order by ts) as prev_soil
    from windows w
  ), metrics as (
    select ts, next_ts, daylight, greatest(peak,
             case when (th #>> '{lux,high}')::float8 < any(bucket) then agent_private.median(bucket) end,
             case when brightest > (th #>> '{lux,high}')::float8 then
               (select percentile_cont(0.5) within group (order by lux)
                from unnest(times,levels) as u(at_time,lux) where at_time > ts - interval '24 hours') end
           ) as bright,
           case when not p_care_only or (th #>> '{soil_pct,low}')::float8 > any(soils)
                then agent_private.median(soils) end as moisture,
           case when (th #>> '{temperature_c,low}')::float8 > any(temps)
                  or (th #>> '{temperature_c,high}')::float8 < any(temps)
                then agent_private.median(temps) end as degrees,
           case when not p_care_only then agent_private.median(humidities) end as humidity,
           hum_at, soil_at, hum_ok, soil_ok,
           max(ts) filter (where ts = hum_at and (prev_hum is null or ts - prev_hum > interval '15 minutes')) over w as hum_start,
           max(ts) filter (where ts = soil_at and (prev_soil is null or ts - prev_soil > interval '15 minutes')) over w as soil_start
    from gaps join light using (bin)
    window w as (order by ts)
  ), evaluated as materialized (
    select * from metrics where ts >= p_from
  )
  select ts, case when next_ts - ts > interval '180 seconds' then ts + interval '1 minute' else next_ts end,
    case
      when moisture < (th #>> '{soil_pct,low}')::float8 then 'thirsty'
      when degrees < (th #>> '{temperature_c,low}')::float8 then 'too_cold'
      when degrees > (th #>> '{temperature_c,high}')::float8 then 'too_warm'
      when bright > (th #>> '{lux,critical_high}')::float8 then 'uneasy'
      when daylight < (th #>> '{lux,critical_low}')::float8 then 'needs_light'
      when bright > (th #>> '{lux,high}')::float8 then 'uneasy'
      when daylight < (th #>> '{lux,low}')::float8 then 'needs_light'
      when not p_care_only and (
        humidity < (th #>> '{humidity_pct,low}')::float8
        or humidity > (th #>> '{humidity_pct,critical_high}')::float8
        or moisture > (th #>> '{soil_pct,critical_high}')::float8
        or (humidity > (th #>> '{humidity_pct,high}')::float8
            and hum_at >= ts - interval '15 minutes' and hum_start <= ts - interval '11 hours 50 minutes'
            and (hum_ok is null or hum_ok <= ts - interval '12 hours'))
        or (moisture > (th #>> '{soil_pct,high}')::float8
            and soil_at >= ts - interval '15 minutes' and soil_start <= ts - interval '47 hours 50 minutes'
            and (soil_ok is null or soil_ok <= ts - interval '48 hours'))
      ) then 'uneasy'
      else 'thriving' end
  from evaluated;
end $$;

create function agent_private.mood(s public.plant_status_v, tz text, quiet_start time, quiet_end time,
                                   status_changed_at timestamptz)
  returns table (mood text, headline text, detail text, metric text, since timestamptz, in_quiet_hours boolean)
  language plpgsql stable security invoker set search_path = '' as $$
declare
  wall timestamp := s.computed_at at time zone tz;
  boundary time;
  lower_bound timestamptz := '-infinity';
  sensor_mood text;
  scan_from timestamptz;
begin
  in_quiet_hours := agent_private.is_quiet(wall::time, quiet_start, quiet_end);
  case
    when s.overall = 'no_data' then
      mood := 'no_data'; headline := 'Waiting for my sensor'; detail := 'I have not had a reading yet';
    when s.overall = 'offline' then
      mood := 'offline'; headline := 'Can''t feel my sensor';
      detail := 'No readings since ' || to_char(s.latest_reading_at at time zone tz, 'HH24:MI');
      since := least(
        case when s.device_status = 'offline' then coalesce(status_changed_at, s.latest_reading_at) end,
        case when s.latest_reading_at < s.computed_at - interval '180 seconds'
             then s.latest_reading_at + interval '1 minute' end, s.computed_at);
    when s.soil_status in ('low', 'critical_low') then
      mood := 'thirsty'; headline := 'A little thirsty'; metric := 'soil';
      detail := case when s.light_status = 'ok' and s.temperature_status = 'ok' and s.humidity_status = 'ok'
                     then 'Soil is drying out, light and air are fine' else 'My soil is drying out' end;
    when s.temperature_status in ('low', 'critical_low') then
      mood := 'too_cold'; headline := 'A bit too cold'; metric := 'temperature';
      detail := 'I could use a warmer spot, away from drafts';
    when s.temperature_status in ('high', 'critical_high') then
      mood := 'too_warm'; headline := 'A bit too warm'; metric := 'temperature';
      detail := 'I could use a cooler spot, away from the heat';
    when s.light_status in ('low', 'critical_low') then
      mood := 'needs_light'; headline := 'Needs more light'; metric := 'light';
      detail := 'It has been dim here during the day';
    when cardinality(s.issues) > 0 then
      mood := 'uneasy'; headline := 'Not quite right'; metric := s.issues[1];
      detail := case metric when 'humidity' then s.humidity_label when 'light' then s.light_label
                            when 'soil' then s.soil_label else s.temperature_label end;
    when in_quiet_hours then
      mood := 'resting'; headline := 'Resting'; detail := 'Quiet hours, everything is fine';
    else
      mood := 'thriving'; headline := 'Feeling great';
      detail := case when 'unknown' in (s.temperature_status, s.humidity_status, s.light_status, s.soil_status)
                     then 'My available readings are in range' else 'Moist soil, bright light, cozy air' end;
  end case;

  if mood not in ('no_data','offline') then
    sensor_mood := case when mood = 'resting' then 'thriving' else mood end;
    if sensor_mood = 'thriving' and quiet_start <> quiet_end then
      boundary := case when in_quiet_hours then quiet_start else quiet_end end;
      lower_bound := (wall::date - (wall::time < boundary)::int + boundary) at time zone tz;
    end if;
    scan_from := greatest(lower_bound, s.computed_at - interval '24 hours');
    loop
      with points as (
        select h.*, lag(h.ended_at) over w as prev_end, lag(h.mood) over w as prev_mood
        from agent_private.history(s.plant_id, scan_from - interval '3 minutes', s.computed_at, false) h
        window w as (order by h.started_at)
      )
      select case when bool_or(h.mood <> sensor_mood and h.started_at = s.latest_reading_at)
                  then s.computed_at
                  else coalesce(max(h.started_at) filter (where h.mood = sensor_mood and
                    (h.prev_mood is distinct from sensor_mood or h.prev_end < h.started_at)), s.latest_reading_at)
             end into since from points h;
      exit when since > scan_from or scan_from = lower_bound;
      scan_from := lower_bound;
    end loop;
    since := least(s.computed_at, greatest(lower_bound, since));
  end if;
  return next;
end $$;

create view public.plant_mood_v with (security_invoker = true) as
select s.plant_id, m.mood, m.headline, m.detail, m.metric, m.since, s.latest_reading_at as based_on_reading_at,
       m.in_quiet_hours, s.computed_at
from public.plant_status_v s
join public.plants p on p.id = s.plant_id
join public.agent_settings a on a.plant_id = p.id
left join public.devices d on d.id = s.device_id
cross join lateral agent_private.mood(s, p.timezone, a.quiet_start, a.quiet_end, d.status_changed_at) m;

create table agent_private.care_day_records (
  plant_id uuid not null references public.plants(id) on delete cascade,
  day date not null,
  observed boolean not null,
  needs_care boolean not null,
  streak_ok boolean not null,
  primary key (plant_id, day)
);
alter table agent_private.care_day_records enable row level security;
revoke all on agent_private.care_day_records from public, anon, authenticated, service_role;
grant select on agent_private.care_day_records to authenticated, service_role;
create policy care_day_owner on agent_private.care_day_records for select to authenticated
  using (plant_id in (select id from public.plants where owner_id = (select auth.uid())));

create function agent_private.care_days(p_plant_id uuid, created timestamptz, tz text, p_now timestamptz)
  returns table (day date, observed boolean, needs_care boolean, streak_ok boolean)
  language sql stable security invoker set search_path = '' as $$
  with archived as materialized (
    select day, observed, needs_care, streak_ok from agent_private.care_day_records
    where plant_id = p_plant_id and day >= (created at time zone tz)::date and day < (p_now at time zone tz)::date
  ), points as (
    select h.started_at, h.ended_at, h.mood in ('thirsty','too_cold','too_warm','needs_light') as needs
    from agent_private.history(p_plant_id, greatest((created at time zone tz)::date,
      (select max(day) from archived))::timestamp at time zone tz, p_now, true) h
  ), changes as (
    select *, lag(ended_at) over w as prev_end, lag(needs) over w as prev_needs
    from points window w as (order by started_at)
  ), runs as (
    select *, count(*) filter (where prev_end < started_at or prev_needs is distinct from needs)
              over (order by started_at) as episode
    from changes
  ), spans as (
    select min(started_at) as first_at, max(ended_at) as last_at, needs
    from runs group by episode, needs
  ), dates as (
    select (p_now at time zone tz)::date - n as day
    from generate_series(0, greatest(6, (p_now at time zone tz)::date - (created at time zone tz)::date)) g(n)
  ), days as (
    select day, day::timestamp at time zone tz as lo, (day+1)::timestamp at time zone tz as hi from dates
    where not exists (select 1 from archived a where a.day = dates.day)
  )
  select * from archived
  union all
  select d.day, count(s.first_at) > 0,
         coalesce(sum(least(s.last_at,d.hi) - greatest(s.first_at,d.lo)) filter (where s.needs)
                  >= interval '1 hour', false),
         not coalesce(bool_or(s.needs and s.first_at + interval '12 hours' <= s.last_at
                              and s.first_at + interval '12 hours' < d.hi), false)
  from days d left join spans s on s.first_at < d.hi and (s.last_at > d.lo or s.first_at = d.lo)
  group by d.day
$$;

create schema agent_cron;
revoke all on schema agent_cron from public, anon, authenticated, service_role;

create function agent_cron.invalidate_late_care_days() returns trigger
  language plpgsql security definer set search_path = '' as $$
begin
  delete from agent_private.care_day_records c using (
    select p.id, min((greatest(r.recorded_at - interval '3 minutes', s.sealed_before)
                        at time zone p.timezone)::date) as first_day
    from new_readings r join public.devices d on d.id = r.device_id
    join public.plants p on p.id = d.plant_id
    left join public.rollup_seals s on s.device_id = d.id
    where r.clock_source in ('ntp','backfilled')
      and r.recorded_at >= coalesce(s.sealed_before, '-infinity')
    group by p.id
  ) late where c.plant_id = late.id and c.day >= late.first_day;
  return null;
end $$;
revoke all on function agent_cron.invalidate_late_care_days() from public, anon, authenticated, service_role;
create trigger readings_invalidate_late_care_days after insert on public.readings
  referencing new table as new_readings for each statement execute function agent_cron.invalidate_late_care_days();

alter function public.apply_retention() set schema agent_cron;
create function public.apply_retention() returns void
  language plpgsql security definer set search_path = '' as $$
begin
  perform pg_catalog.pg_advisory_xact_lock(727001);
  perform pg_catalog.set_config('lock_timeout', '60s', true);
  lock table public.readings in share row exclusive mode;

  insert into agent_private.care_day_records (plant_id, day, observed, needs_care, streak_ok)
  select p.id, c.day, c.observed, c.needs_care, c.streak_ok
    from public.plants p join public.devices d on d.plant_id = p.id
    cross join lateral agent_private.care_days(p.id, p.created_at, p.timezone, now()) c
   where c.day >= (p.created_at at time zone p.timezone)::date
     and c.day < ((now() - interval '3 minutes') at time zone p.timezone)::date
  on conflict do nothing;

  perform agent_cron.apply_retention();
end $$;
revoke all on function public.apply_retention() from public, anon, authenticated;

create function agent_private.forecast(p_plant_id uuid, p_now timestamptz, tz text,
                                      watered_at timestamptz, fertilised_at timestamptz)
  returns table (next_water_at timestamptz, next_water_hint text, upcoming jsonb)
  language sql stable security invoker set search_path = '' as $$
  with recent as (
    select r.recorded_at as ts, extract(epoch from (r.recorded_at - p_now))::float8 / 3600 as hours,
           case when watered_at is null or r.recorded_at >= watered_at then r.soil_pct end as soil,
           r.humidity_pct as hum
    from public.devices d join public.readings_v r on r.device_id = d.id
    where d.plant_id = p_plant_id and d.status <> 'offline' and r.clock_source in ('ntp','backfilled')
      and r.recorded_at between p_now - interval '24 hours' and p_now
  ), fit as (
    select max(ts) as latest, regr_slope(soil, hours) as drying, regr_slope(hum, hours) as humidity_rate,
           percentile_cont(0.5) within group (order by hum) filter (where ts > p_now - interval '30 minutes') as humidity,
           public.effective_thresholds(p_plant_id) as th
    from recent
  ), estimate as (
    select ts, case when latest >= p_now - interval '180 seconds' and drying < 0 and soil is not null
                          and (th #>> '{soil_pct,low}') is not null
                    then greatest(0, soil - (th #>> '{soil_pct,low}')::float8) / -drying
               end as hours_left,
           case when latest >= p_now - interval '180 seconds' then
             case when public.threshold_status(humidity, th -> 'humidity_pct') in ('low', 'critical_low')
                       then 'Air is a bit dry'
                  when humidity_rate < 0 and humidity + humidity_rate * 24 < (th #>> '{humidity_pct,ok_low}')::float8
                       then 'Air is getting drier' end
           end as mist_hint
    from fit left join lateral (
      select soil, ts from recent where soil is not null and ts > p_now - interval '10 minutes'
      order by ts desc limit 1
    ) last_sample on true
  ), deadlines as (
    select mist_hint, case when hours_left < 8760 then greatest(p_now, ts + interval '1 hour' * hours_left) end as due
    from estimate
  ), dated as (
    select *, (due at time zone tz)::date - (p_now at time zone tz)::date as days from deadlines
  ), forecast as (
    select *, case when days is null then 'Check my soil' when days = 0 then 'Today'
                   when days = 1 then 'Tomorrow' else 'In about ' || days || ' days' end as hint
    from dated
  )
  select due, hint, (
    select jsonb_agg(jsonb_build_object('kind', kind, 'title', title, 'due_at', due_at, 'hint', item_hint,
                                        'reason', reason) order by due_at, ord)
    from (values
      (1, 'watered', 'Water', due, hint, 'soil_drying'),
      (2, 'misted', 'Mist my leaves', case when mist_hint is not null then p_now end, mist_hint, 'humidity_low'),
      (3, 'fertilised', 'Fertilise', coalesce(((fertilised_at at time zone tz) + interval '28 days') at time zone tz, p_now),
       case when fertilised_at is null then 'Not logged yet' else 'Every 4 weeks' end,
       case when fertilised_at is null then 'not_logged' else 'schedule' end)
    ) items(ord, kind, title, due_at, item_hint, reason)
    where due_at is not null
  ) from forecast
$$;

create function agent_private.care_overview_at(p_plant_id uuid, p_now timestamptz) returns jsonb
  language plpgsql stable security invoker set search_path = '' as $$
declare
  plant public.plants;
  today date;
  result jsonb;
begin
  select * into plant from public.plants where id = p_plant_id;
  if not found then raise exception 'plant_not_found' using errcode = 'P0002'; end if;
  today := (p_now at time zone plant.timezone)::date;
  with events as (
    select e.id, e.kind, e.occurred_at, e.note, e.source, (e.occurred_at at time zone plant.timezone)::date as day
    from public.care_events e where e.plant_id = p_plant_id and e.occurred_at <= p_now
  ), kinds as (
    select * from unnest(array['watered','misted','fertilised','repotted','moved']) with ordinality as k(kind, ord)
  ), per_kind as (
    select k.kind, max(e.occurred_at) as last_at,
           count(e.id) filter (where e.occurred_at >= p_now - interval '720 hours') as n
    from kinds k left join events e using (kind) group by k.kind
  ), totals as (
    select jsonb_object_agg(kind, n) as counts, jsonb_object_agg(kind, last_at) as last_by_kind,
           max(last_at) filter (where kind = 'watered') as watered_at,
           max(last_at) filter (where kind = 'fertilised') as fertilised_at from per_kind
  ), days as (
    select * from agent_private.care_days(p_plant_id, plant.created_at, plant.timezone, p_now)
  ), streak as (
    select count(*) as n, min(day) as first_day from days
    where observed and day > coalesce((select max(day) from days where not streak_ok), '-infinity'::date)
  ), week as (
    select jsonb_agg(jsonb_build_object(
      'date', d.day, 'is_today', d.day = today, 'streak_ok', d.streak_ok, 'needs_care', d.needs_care,
      'care_kinds', array(select k.kind from kinds k where exists
        (select 1 from events e where e.day = d.day and e.kind = k.kind) order by k.ord)
    ) order by d.day) as strip from days d where d.day >= today - 6
  )
  select jsonb_build_object(
    'plant_id', plant.id, 'timezone', plant.timezone, 'today', today,
    'streak_days', streak.n, 'streak_since', streak.first_day, 'week', week.strip,
    'last_event', (select to_jsonb(e) - 'day' from events e order by occurred_at desc, id desc limit 1),
    'next_water_at', f.next_water_at, 'next_water_hint', f.next_water_hint, 'upcoming', f.upcoming,
    'counts_30d', t.counts, 'last_by_kind', t.last_by_kind
  ) into result
  from totals t cross join streak cross join week
  cross join lateral agent_private.forecast(p_plant_id, p_now, plant.timezone, t.watered_at, t.fertilised_at) f;
  return result;
end $$;

create function public.care_overview(p_plant_id uuid) returns jsonb
  language sql stable security invoker set search_path = '' as $$
  select agent_private.care_overview_at(p_plant_id, now())
$$;

create function public.agent_due_plants(p_now timestamptz default now())
  returns table (plant_id uuid, owner_id uuid, nickname text, timezone text, local_now timestamp,
    mood text, mood_since timestamptz, mood_metric text, in_quiet_hours boolean,
    check_in_mode text, quiet_start time, quiet_end time, notify_care boolean, notify_morning boolean,
    notify_weekly_insight boolean, show_on_lock_screen boolean, last_mood text, last_mood_since timestamptz,
    held_needs text[], has_messages boolean, last_by_trigger jsonb, due_reminder_ids bigint[], last_care_at timestamptz,
    headline text, detail text, based_on_reading_at timestamptz)
  language sql stable security invoker set search_path = '' as $$
  select p.id, p.owner_id, p.nickname, p.timezone, p_now at time zone p.timezone,
         m.mood, m.since, m.metric, m.in_quiet_hours,
         a.check_in_mode, a.quiet_start, a.quiet_end, a.notify_care, a.notify_morning,
         a.notify_weekly_insight, a.show_on_lock_screen, st.last_mood, st.last_mood_since,
         coalesce(st.held_needs, '{}'::text[]), messages.has_messages, messages.last_by_trigger,
         array(select r.id from public.reminders r where r.plant_id = p.id and r.due_at <= p_now
               and r.cancelled_at is null and r.sent_at is null order by r.due_at, r.id),
         (select max(e.occurred_at) from public.care_events e where e.plant_id = p.id and e.occurred_at <= p_now),
         m.headline, m.detail, s.latest_reading_at
  from agent_private.status_at(p_now) s
  join public.plants p on p.id = s.plant_id
  join public.agent_settings a on a.plant_id = p.id
  left join public.devices d on d.id = s.device_id
  left join public.agent_state st on st.plant_id = p.id
  cross join lateral (
    select count(*) > 0 as has_messages,
           coalesce(jsonb_object_agg(x.trigger, x.latest) filter (where x.trigger is not null), '{}') as last_by_trigger
    from (select c.trigger, max(c.created_at) as latest from public.chat_messages c
          where c.plant_id = p.id and c.created_at <= p_now group by c.trigger) x
  ) messages
  cross join lateral agent_private.mood(s, p.timezone, a.quiet_start, a.quiet_end, d.status_changed_at) m
  where s.device_id is not null or not messages.has_messages
$$;

revoke all on all functions in schema agent_private from public, anon, authenticated;
grant execute on all functions in schema agent_private to authenticated, service_role;
revoke all on function agent_private.status_at(timestamptz), public.agent_due_plants(timestamptz)
  from public, anon, authenticated;
grant execute on function agent_private.status_at(timestamptz), public.agent_due_plants(timestamptz) to service_role;
revoke all on public.plant_mood_v from public, anon, authenticated;
grant select on public.plant_mood_v to authenticated, service_role;
revoke all on function public.care_overview(uuid) from public, anon;
grant execute on function public.care_overview(uuid) to authenticated, service_role;
