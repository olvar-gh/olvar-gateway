create function agent_private.sensor_history(p_plant_id uuid, p_from timestamptz, p_clock timestamptz,
                                             p_care_only boolean, p_day_ended boolean)
  returns table (started_at timestamptz, ended_at timestamptz, mood text)
  language plpgsql stable security invoker set search_path = '' set enable_nestloop = off as $$
declare
  dev public.devices;
  tz text;
  th jsonb;
  cutoff timestamptz := p_clock;
begin
  select d.* into dev from public.devices d where d.plant_id = p_plant_id;
  if not found then return; end if;
  select p.timezone, public.effective_thresholds(p.id) into tz, th
    from public.plants p where p.id = p_plant_id;
  if not p_day_ended and dev.status = 'offline' and dev.status_changed_at <= p_clock then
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
      and (r.recorded_at < cutoff or not p_day_ended)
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

create or replace function agent_private.history(p_plant_id uuid, p_from timestamptz, p_now timestamptz,
                                                 p_care_only boolean)
  returns table (started_at timestamptz, ended_at timestamptz, mood text)
  language sql stable security invoker set search_path = '' as $$
  select * from agent_private.sensor_history(p_plant_id, p_from, p_now, p_care_only, false)
$$;

create function agent_private.care_day(p_plant_id uuid, p_first_day date, tz text, p_day date, p_now timestamptz)
  returns table (observed boolean, needs_care boolean, streak_ok boolean)
  language sql stable security invoker set search_path = '' as $$
  with bounds as (
    select p_day::timestamp at time zone tz as lo, (p_day + 1)::timestamp at time zone tz as hi
  ), clock as (
    select lo, hi, least(p_now, hi) as evaluated_at, p_now >= hi as day_ended from bounds
  ), points as (
    select h.started_at, h.ended_at, h.mood in ('thirsty','too_cold','too_warm','needs_light') as needs
    from clock c cross join lateral agent_private.sensor_history(p_plant_id,
      greatest(p_first_day, p_day - 1)::timestamp at time zone tz, c.evaluated_at, true, c.day_ended) h
    where exists (
      select 1 from public.devices d join public.readings r on r.device_id = d.id
      where d.plant_id = p_plant_id and r.clock_source in ('ntp','backfilled')
        and r.recorded_at >= c.lo - interval '180 seconds' and r.recorded_at < c.hi
    )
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
  )
  select count(s.first_at) > 0,
         coalesce(sum(least(s.last_at, c.hi) - greatest(s.first_at, c.lo)) filter (where s.needs)
                  >= interval '1 hour', false),
         not coalesce(bool_or(s.needs and s.first_at + interval '12 hours' <= s.last_at
                              and s.first_at + interval '12 hours' < c.hi), false)
  from clock c left join spans s on s.first_at < c.hi and (s.last_at > c.lo or s.first_at = c.lo)
$$;

create or replace function agent_private.care_days(p_plant_id uuid, created timestamptz, tz text, p_now timestamptz)
  returns table (day date, observed boolean, needs_care boolean, streak_ok boolean)
  language sql stable security invoker set search_path = '' as $$
  with archived as materialized (
    select day, observed, needs_care, streak_ok from agent_private.care_day_records
    where plant_id = p_plant_id and day <= (p_now at time zone tz)::date
  ), bounds as (
    select (p_now at time zone tz)::date as today, (created at time zone tz)::date as first_day,
           greatest((created at time zone tz)::date, max(day) + 1) as live_from
    from archived
  ), dates as (
    select b.today - n as day, b.first_day, b.live_from
    from bounds b cross join lateral generate_series(0, greatest(6, b.today - b.live_from)) g(n)
  )
  select * from archived
  union all
  select day, false, false, true from dates
   where day < live_from and not exists (select 1 from archived a where a.day = dates.day)
  union all
  select d.day, c.observed, c.needs_care, c.streak_ok
  from dates d cross join lateral agent_private.care_day(p_plant_id, d.first_day, tz, d.day, p_now) c
  where d.day >= d.live_from
$$;

revoke all on function agent_private.sensor_history(uuid, timestamptz, timestamptz, boolean, boolean),
  agent_private.care_day(uuid, date, text, date, timestamptz) from public, anon;
grant execute on function agent_private.sensor_history(uuid, timestamptz, timestamptz, boolean, boolean),
  agent_private.care_day(uuid, date, text, date, timestamptz) to authenticated, service_role;

create or replace function agent_cron.seal_before_input_change() returns trigger
  language plpgsql security definer set search_path = '' as $$
begin
  if tg_table_name = 'plants' then
    perform agent_cron.seal_care_days(old.id);
    return new;
  end if;
  if tg_table_name = 'plant_profiles' then
    perform agent_cron.seal_care_days(p.id) from public.plants p where p.profile_id = old.id;
    return new;
  end if;
  if tg_op = 'INSERT' then
    perform pg_catalog.pg_advisory_xact_lock(727001);
    perform pg_catalog.pg_advisory_xact_lock(727002);
    perform agent_cron.seal_care_days(new.plant_id);
    return new;
  end if;
  if old.plant_id is not null then
    perform agent_cron.seal_care_days(old.plant_id);
  end if;
  if tg_op = 'DELETE' then
    return old;
  end if;
  if new.plant_id is not null and new.plant_id is distinct from old.plant_id then
    perform agent_cron.seal_care_days(new.plant_id);
  end if;
  return new;
end $$;

drop trigger devices_lock_care_inputs on public.devices;
create trigger devices_lock_care_inputs
  before delete or update of plant_id, soil_dry_raw, soil_wet_raw on public.devices
  for each statement execute function agent_cron.lock_care_inputs();

drop trigger plants_lock_care_inputs on public.plants;
create trigger plants_lock_care_inputs before update of timezone, threshold_overrides, profile_id, created_at
  on public.plants for each statement execute function agent_cron.lock_care_inputs();
drop trigger plants_seal_care_days on public.plants;
create trigger plants_seal_care_days before update of timezone, threshold_overrides, profile_id, created_at
  on public.plants
  for each row when (old.timezone is distinct from new.timezone
                     or old.threshold_overrides is distinct from new.threshold_overrides
                     or old.profile_id is distinct from new.profile_id
                     or old.created_at is distinct from new.created_at)
  execute function agent_cron.seal_before_input_change();

create function agent_cron.seal_before_reading_change() returns trigger
  language plpgsql security definer set search_path = '' as $$
begin
  perform agent_cron.seal_care_days(p.id)
    from public.devices d join public.plants p on p.id = d.plant_id
   where d.id = old.device_id
     and (old.recorded_at at time zone p.timezone)::date < (now() at time zone p.timezone)::date;
  if tg_op = 'DELETE' then
    return old;
  end if;
  perform agent_cron.seal_care_days(p.id)
    from public.devices d join public.plants p on p.id = d.plant_id
   where d.id = new.device_id
     and (new.recorded_at at time zone p.timezone)::date < (now() at time zone p.timezone)::date;
  return new;
end $$;

create function agent_cron.seal_before_readings_truncate() returns trigger
  language plpgsql security definer set search_path = '' as $$
begin
  perform agent_cron.seal_care_days(d.plant_id) from public.devices d where d.plant_id is not null;
  return null;
end $$;

revoke all on function agent_cron.seal_before_reading_change(), agent_cron.seal_before_readings_truncate()
  from public, anon, authenticated, service_role;

create trigger readings_seal_before_change
  before update of device_id, recorded_at, clock_source, temperature_c, humidity_pct, lux, soil_raw
  on public.readings
  for each row when ((old.device_id, old.recorded_at, old.clock_source, old.temperature_c, old.humidity_pct,
                      old.lux, old.soil_raw) is distinct from
                     (new.device_id, new.recorded_at, new.clock_source, new.temperature_c, new.humidity_pct,
                      new.lux, new.soil_raw))
  execute function agent_cron.seal_before_reading_change();
create trigger readings_seal_before_delete before delete on public.readings
  for each row execute function agent_cron.seal_before_reading_change();
create trigger readings_seal_before_truncate before truncate on public.readings
  for each statement execute function agent_cron.seal_before_readings_truncate();
