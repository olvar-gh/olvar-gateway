
do $$
declare
  v_owner constant uuid := '00000000-0000-4000-8000-0000000000a1';
  v_plant constant uuid := '00000000-0000-4000-8000-0000000000b1';
  v_tz text := coalesce(nullif(current_setting('olvar.seed_timezone', true), ''), 'Asia/Seoul');
  v_insight bigint;
begin
  insert into auth.users (instance_id, id, aud, role, email, encrypted_password, email_confirmed_at,
                          raw_app_meta_data, raw_user_meta_data, created_at, updated_at,
                          confirmation_token, recovery_token, email_change_token_new, email_change)
  values ('00000000-0000-0000-0000-000000000000', v_owner, 'authenticated', 'authenticated', 'dev@olvar.local',
          extensions.crypt('olvar-dev-password', extensions.gen_salt('bf')), now(),
          '{"provider":"email","providers":["email"]}', '{}', now(), now(), '', '', '', '');

  insert into auth.identities (provider_id, user_id, identity_data, provider, last_sign_in_at, created_at, updated_at)
  values (v_owner::text, v_owner,
          jsonb_build_object('sub', v_owner::text, 'email', 'dev@olvar.local', 'email_verified', true),
          'email', now(), now(), now());

  insert into public.plants (id, owner_id, profile_id, nickname, location, timezone)
  values (v_plant, v_owner, 'spathiphyllum', 'Lily', 'Living room window', v_tz);

  insert into public.devices (id, owner_id, plant_id, fw, status, status_changed_at, last_seen_at,
                              soil_dry_raw, soil_wet_raw, soil_calibrated_at)
  values ('olvar-a1b2c3', v_owner, v_plant, '0.1.0', 'online', now() - interval '24 hours', now(),
          2900, 1300, now() - interval '3 days');

  insert into public.gateways (id, owner_id, version, buffer_depth, last_seen_at)
  values ('olvar-gw', v_owner, '0.1.0', 0, now());

  insert into public.readings (device_id, recorded_at, received_at, boot_id, seq, uptime_ms,
                               temperature_c, humidity_pct, lux, soil_raw, rssi_dbm, clock_source)
  select 'olvar-a1b2c3', t.ts, t.ts + interval '1 second', t.boot_id,
         t.seq, t.seq::bigint * 60000 + 4000,
         case when t.i % 97 = 0 then null else round((22 + 3 * sin(t.phase))::numeric, 1) end,
         case when t.i % 97 = 0 then null else round((52 - 6 * sin(t.phase))::numeric, 1) end,
         case when t.local_h between 6 and 20 then round((1800 * sin(pi() * (t.local_h - 6) / 14))::numeric, 1)
              else 0 end,
         case when t.ts < now() - interval '30 hours'
              then 2300 + (extract(epoch from t.ts - (now() - interval '48 hours')) / 3600 * 15)::int
              else 1450 + (extract(epoch from t.ts - (now() - interval '30 hours')) / 3600 * 25)::int end,
         -60 - (t.i % 7),
         'ntp'
  from (
    select g.i, g.ts,
           case when g.ts < now() - interval '24 hours' then '3fa9c2e1' else 'b7d04e5a' end as boot_id,
           (row_number() over (partition by g.ts < now() - interval '24 hours' order by g.ts) - 1)::int as seq,
           extract(hour from g.ts at time zone v_tz) + extract(minute from g.ts at time zone v_tz) / 60.0 as local_h,
           2 * pi() * (extract(hour from g.ts at time zone v_tz) - 9) / 24 as phase
    from (select i, date_trunc('minute', now()) - (2879 - i) * interval '1 minute' as ts
          from generate_series(0, 2879) as i) as g
  ) as t;

  update public.agent_settings
     set check_in_mode = 'morning_evening', quiet_start = '22:00', quiet_end = '07:00',
         notify_care = true, notify_morning = true, notify_weekly_insight = true, show_on_lock_screen = true
   where plant_id = v_plant;

  insert into public.care_events (plant_id, kind, note, occurred_at, source, created_at)
  select v_plant, e.kind, e.note, e.at, e.source, e.at
  from (values
    ('fertilised', 'Half-strength feed', now() - interval '20 days', 'quick_action'),
    ('watered',    null::text,           now() - interval '13 days', 'quick_action'),
    ('watered',    null,                 now() - interval '10 days', 'quick_action'),
    ('watered',    null,                 now() - interval '7 days',  'quick_action'),
    ('moved',      'Away from the radiator', now() - interval '6 days', 'quick_action'),
    ('watered',    null,                 now() - interval '4 days',  'notification'),
    ('misted',     null,                 now() - interval '2 days',  'quick_action'),
    ('watered',    'About one glass',    now() - interval '30 hours', 'chat')
  ) as e(kind, note, at, source);

  insert into public.chat_messages (plant_id, role, kind, trigger, content, dedupe_key, created_at)
  values (v_plant, 'plant', 'text', 'welcome',
          'Hi, I am Lily! I will tell you how I feel, and you can ask me anything about my care.',
          'welcome', now() - interval '3 days');

  with q as (
    insert into public.chat_messages (plant_id, role, content, created_at)
    values (v_plant, 'user', 'When do I need water?', now() - interval '31 hours')
    returning id)
  insert into public.chat_messages (plant_id, role, kind, trigger, content, reply_to, based_on_reading_at, payload,
                                    error, created_at)
  select v_plant, 'plant', 'text', 'reply', 'Soon, please! My soil is getting dry. About one glass would be perfect.',
         q.id, now() - interval '31 hours',
         '{"suggestions":[{"label":"Show my care history","action":"open_care"}]}', null, now() - interval '31 hours'
  from q;

  insert into public.chat_messages (plant_id, role, kind, content, payload, created_at)
  select v_plant, 'event', 'event', public.care_event_label(array['watered'], e.occurred_at, v_tz),
         jsonb_build_object('label', public.care_event_label(array['watered'], e.occurred_at, v_tz),
                            'kinds', jsonb_build_array('watered'), 'occurred_at', e.occurred_at,
                            'event_ids', jsonb_build_array(e.id)),
         e.occurred_at
  from public.care_events e
  where e.plant_id = v_plant and e.kind = 'watered' and e.source = 'chat';

  insert into public.insights (plant_id, kind, title, body, period_start, period_end, created_at)
  values (v_plant, 'soil_drying', 'I dry faster on bright days',
          'My soil dried about twice as fast on the sunny days last week. Check me a day earlier when it is bright.',
          (date_trunc('week', now() at time zone v_tz) - interval '7 days')::date,
          (date_trunc('week', now() at time zone v_tz) - interval '1 day')::date,
          now() - interval '20 hours')
  returning id into v_insight;

  insert into public.chat_messages (plant_id, role, kind, trigger, content, payload, dedupe_key, created_at)
  select v_plant, 'plant', 'text', 'insight',
         'I noticed something this week: my soil dries faster on bright days. Peek at me a day earlier when it is sunny.',
         jsonb_build_object('insight_id', i.id), 'insight:' || i.period_start, i.created_at
  from public.insights i where i.id = v_insight;

  update public.plants set chat_last_read_id = (select max(id) from public.chat_messages where plant_id = v_plant)
   where id = v_plant;

  insert into public.chat_messages (plant_id, role, kind, trigger, content, payload, based_on_reading_at, dedupe_key,
                                    created_at)
  select v_plant, 'plant', 'text', 'check_in',
         'Quick check-in: I feel great. My soil is still moist from yesterday and the light is just right.',
         '{"mood":"thriving","suggestions":[{"label":"When do I need water?","action":"send"},{"label":"How do you feel?","action":"open_mood"}]}',
         now() - interval '2 hours',
         'check_in:' || ((now() - interval '2 hours') at time zone v_tz)::date || ':' ||
           case when extract(hour from (now() - interval '2 hours') at time zone v_tz) < 11 then 'morning'
                when extract(hour from (now() - interval '2 hours') at time zone v_tz) < 17 then 'midday'
                else 'evening' end,
         now() - interval '2 hours';
end $$;
