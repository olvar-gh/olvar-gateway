create or replace function agent_cron.rebuild_care_days_on_calibration_change() returns trigger
  language plpgsql security definer set search_path = '' as $$
begin
  if new.plant_id = old.plant_id then
    perform agent_cron.reopen_recomputable_care_days(new.plant_id);
  end if;
  return null;
end $$;

select cron.schedule('olvar-reminder-requests-purge', '40 3 * * *',
  $$delete from agent_private.reminder_requests q using public.reminders r
    where q.reminder_id = r.id and r.created_at < now() - interval '7 days'$$);
