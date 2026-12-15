# Runbook for the Pi gateway and Agent space

Commands run on the Pi over SSH (`ssh <pi-user>@olvar-gw.local`) unless they say otherwise. First-time setup is in
[DEPLOY.md](DEPLOY.md).

## Health check

```sh
systemctl status mosquitto olvar-gateway --no-pager
sudo -u olvar /opt/olvar-gateway/venv/bin/python -m olvar_gateway status
journalctl -u olvar-gateway --since "1 hour ago" --no-pager
timedatectl | grep synchronized
```

| What you see | Meaning | What to do |
|---|---|---|
| `queue_depth` grows, `last_error` mentions 401/403/`42501` | the secret key was deleted or rotated | create a new `gateway` key (DEPLOY.md A3), put it in `gateway.env`, restart |
| `last_error` mentions 404 or `PGRST`, or the log shows `device … update failed, will retry: schema 400 PGRST204` | migrations missing on the project (for example the Pi was updated before `db push`) | `supabase db push --remote` on your computer, at the same tag as the Pi (DEPLOY.md "Updating later") |
| `heartbeat failed: network …` | no internet or the Supabase project is paused | check the Pi's network; in the dashboard, **Restore project** if it is paused (Free projects pause after 7 days without activity) |
| `dead_letters` above 0 | some readings were rejected by the database | `journalctl -u olvar-gateway | grep dead` shows why; they are kept in the outbox file, not uploaded |
| `System clock synchronized: no` | no NTP yet | readings are held and stamped once the clock syncs; check the network |
| gateway `inactive (dead)` with `status=2` | invalid `gateway.env` | run the `--check-config` command from DEPLOY.md B6 and fix what it lists |

Readings are never lost while Supabase is unreachable: the outbox at `/var/lib/olvar-gateway/outbox.db` holds up to
100,000 readings (about 70 days for one device) and uploads them when the connection is back.

## Restart, stop, logs

```sh
sudo systemctl restart olvar-gateway
sudo systemctl stop olvar-gateway
journalctl -u olvar-gateway -f
journalctl -u mosquitto -f
```

Logs are capped at 50 MB in total.

## Update to a new release

On your computer, apply migrations, deploy the three Edge Functions, configure their secrets and verify a
tick before publishing the dashboard web and iOS builds. Follow [Updating later](DEPLOY.md#updating-later).
For v0.2.0, verify that the remote migration list includes all twelve files in order.

- `20261214000100_agent_core.sql`
- `20261214000200_agent_mood_care.sql`
- `20261214000300_agent_cron.sql`
- `20261214000400_agent_fixes.sql`
- `20261214000500_agent_retries_and_timing.sql`
- `20261214000600_agent_care_day_reopening.sql`
- `20261214000700_agent_link_and_reminder_retention.sql`
- `20261214000800_agent_care_day_finality.sql`
- `20261214000900_agent_care_day_plant_removal_and_link_seal.sql`
- `20261214001000_agent_care_day_backfill_and_delete_locks.sql`
- `20261214001100_agent_care_day_own_clock.sql`
- `20261214001200_agent_care_day_backlog_and_owner.sql`

Once the database is up to date, update the Pi over SSH.

```sh
cd ~/olvar-gateway
sudo deploy/update.sh <tag>
```

The full order, and the one-time move from `main` to the first tag `v0.1.0`, are in "Updating later" in
DEPLOY.md.

## Change an MQTT password

Never add `-c`: it would erase every other user.

```sh
sudo mosquitto_passwd /etc/mosquitto/passwd <username>
sudo chown mosquitto:mosquitto /etc/mosquitto/passwd
sudo chmod 0600 /etc/mosquitto/passwd
sudo systemctl restart mosquitto
```

For `olvar-gateway`, also update `MQTT_PASSWORD` in `/etc/olvar-gateway/gateway.env` and
`sudo systemctl restart olvar-gateway`. For the ESP32, also enter the new password in its setup.

## Rotate the Supabase secret key

1. Dashboard → **Project Settings → API Keys → Secret keys**: create a new key (for example `gateway-2`).
2. Put it in `SUPABASE_SECRET_KEY` in `/etc/olvar-gateway/gateway.env` and `sudo systemctl restart olvar-gateway`.
3. Check `status` shows `last_error: none`, then delete the old key in the dashboard.

## Replace the ESP32

v1 links exactly one device to the plant. On your computer or in the dashboard's **SQL Editor**, unlink the old one
(this keeps its history):

```sql
update public.devices set plant_id = null where id = '<old-device-id>';
```

Then, on the Pi, run `tools/setup_plant.py` with the new `--device-id` (DEPLOY.md B8), create its MQTT user
(DEPLOY.md B9) and remove the old one:

```sh
sudo mosquitto_passwd -D /etc/mosquitto/passwd <old-device-id>
sudo systemctl restart mosquitto
```

Calibrate the new probe in the app's Soil calibration screen.

Unlinking saves all completed plant-local days with the old probe and its settings, even before the nightly
job runs. Linking the new probe saves any still pending days first as well, so its readings never fill in
earlier days. When the gateway uploads readings from a previous local day, the database saves pending days
before storing those readings. Replacement, recalibration, timezone changes, new care targets and profile or
preset edits leave saved days and their contribution to the streak intact. A date that becomes today again after
a timezone change keeps its saved result. For an unfinished day, the app uses only the currently linked
sensor and current settings. Until the new sensor reports, today may stop contributing to the streak.
The app never combines the two sensors' readings for today.
A finished plant-local day is evaluated as of its own end: only readings recorded before its local midnight count, and its last reading holds until that midnight when it is within 180 seconds of it, otherwise for one minute. The time of the request, readings recorded after that midnight and the sensor's online or offline status do not change a finished day; the offline cutoff applies only to today and the live mood. Reconnecting the old or new sensor before or after the nightly job therefore gives the
same saved day.
Saved days are removed only when the plant itself is deleted; nothing else purges them.

## The nightly job was off for a long time

The app evaluates every finished day that has no saved record yet, one day at a time. After a few weeks
without the nightly `olvar-retention` job, the care overview can exceed the 8 second client timeout. Saving
the pending days once fixes it. Use the direct connection string from **Connect** in the dashboard as
`postgres`. The SQL Editor stops after 60 seconds. Limit the role and timeout changes to the recovery
transaction so you can check the schedule as `postgres` afterwards.

```sql
begin;
set local statement_timeout = '30min';
set local role service_role;
select public.apply_retention();
commit;

select jobname, active from cron.job where jobname = 'olvar-retention';
```

Expect about 8 seconds per plant for 90 days of one-minute readings. It also removes raw readings older than
90 days, exactly as the nightly job does. Check that the query returns one row with `active` set to true.

## The Pi moved to a different network

The firewall allows MQTT only from the subnet detected at install time. Re-run the installer; it detects the new
subnet (or pass it with `OLVAR_LAN_SUBNET=192.168.1.0/24`):

```sh
cd ~/olvar-gateway
sudo deploy/install.sh
```

## Pause or resume proactive messages

In the Supabase SQL Editor as the job owner, pause only the agent schedule. Telemetry, rollups, owner chat
and care logging continue. A queued POST can still finish. Avoid manual dispatches during the pause.

```sql
select cron.alter_job(jobid, active := false)
from cron.job where jobname = 'olvar-agent-tick';
select jobid, schedule, active from cron.job where jobname = 'olvar-agent-tick';
```

Check for one row with `active = false`. To resume, run both statements with `active := true` in the first
one. Verify `*/5 * * * *` and inspect the next tick. Pending reminders may be due when the job resumes.
If the goal is just to mute push, use the owner's notification settings. The check-in mode
`changes_only` still allows mood changes and reminders.

## Inspect ticks

Start with the SQL Editor. A successful cron run can still mean Vault was incomplete or the HTTP request
failed. The dispatcher queues work asynchronously.

```sql
select j.active, r.start_time, r.end_time, r.status, r.return_message
from cron.job j left join cron.job_run_details r on r.jobid = j.jobid
where j.jobname = 'olvar-agent-tick'
order by r.start_time desc limit 10;

select name, updated_at from vault.secrets
where name in ('olvar_agent_tick_url', 'olvar_agent_tick_secret');

select plant_id, last_tick_at, last_mood, held_needs, tick_lease_until
from public.agent_state order by last_tick_at desc;

select id, plant_id, created_at, trigger, kind, error
from public.chat_messages where dedupe_key is not null order by id desc limit 10;
```

In **Edge Functions → agent-tick → Logs**, look for `agent_tick` with plant, sent, skipped and error counts.
Use [DEPLOY.md C1](DEPLOY.md#c1-run-one-manual-tick) for a fresh request ID and the matching
`net._http_response` row when an extra tick is appropriate. Keep Vault plaintext, request headers, device
tokens and subscription endpoints out of diagnostics.

| Symptom | Check |
|---|---|
| No job or no runs | Confirm migration `20261214000300`, job name, active flag and cron schedule |
| Cron succeeds, no invocation | Check both Vault names and nonempty values, then verify the project and URL path |
| HTTP 401 | Compare the Vault secret with `AGENT_TICK_SECRET` and verify that only `agent-tick` disables gateway JWT checks |
| HTTP 200 with errors | Look for `agent_tick_plant_failed` and the plant ID. Inspect schema and function revisions before the next run |
| Timeout or `busy` | Check `last_tick_at` and logs first. Another call may still finish. The lease expires in 240 seconds |
| No messages | Check the plant timezone, quiet hours, current mood and schedule. `already_sent` means the trigger was handled |
| Messages without push | Check the matching notification switch, active subscriptions and `notify_skipped`, `push_failed` or `notify_failed` logs. Check APNs environment and topic before registering again |

## Rotate scheduler and push credentials

Use the same project and the secret names in [DEPLOY.md A6](DEPLOY.md#a6-deploy-the-functions-and-configure-the-agent).
Keep previous credentials available for rollback until verification, unless compromised.

- **Scheduler**. Pause the job and let pending requests finish. Generate a fresh value with
  `openssl rand -hex 32`. Replace `AGENT_TICK_SECRET` in Edge Function Secrets and edit the existing
  `olvar_agent_tick_secret` in Vault to the same value. Verify `olvar_agent_tick_url` before dispatching.
  Run C1 while paused, check HTTP 200 and an empty `errors` array, then resume. If verification fails,
  correct both copies before resuming.
- **APNs**. Create a replacement key for the same app and environment. Update `APNS_KEY_ID` and
  `APNS_PRIVATE_KEY` together, checking team, topic and environment. Verify a new eligible notification
  on a registered device before revoking the old key. Check for other apps using a team key first.
- **Web Push**. Generate a new pair, update both VAPID secrets and verify `VAPID_SUBJECT`. Rebuild and
  publish web with the matching `EXPO_PUBLIC_VAPID_PUBLIC_KEY`. Existing subscriptions are tied to the
  previous key. Unregister the old endpoint, unsubscribe in the browser and subscribe again on each
  browser with the new build. Verify receipt on the next eligible message.

## Change the Anthropic key

Create a new key on https://console.anthropic.com (**Settings → API keys → Create key**). Then, on your computer,
in a checkout linked to the project:

```sh
printf 'Anthropic API key: '; read -rs ANTHROPIC_API_KEY; echo
supabase secrets set ANTHROPIC_API_KEY="$ANTHROPIC_API_KEY"
unset ANTHROPIC_API_KEY
supabase secrets list
```

Answer `y` to the confirmation. Do not redeploy: Supabase gives the running function the new secret without a
deploy, and a deploy would publish whatever code this checkout has. Check a real reply from the running function
(see "Check that chat answers with Claude" below), then disable the old key in the Console.

## Check that chat answers with Claude

The function list showing `chat` as `ACTIVE` is not enough: when the Anthropic call fails, the function still answers
HTTP 200 with a short fallback text. To see a real reply:

1. Send a chat message in the Olvar app and wait for the answer.
2. Supabase dashboard → **SQL Editor**, run:

```sql
select id, created_at, model, error
from public.chat_messages
where role = 'plant' and trigger = 'reply'
order by id desc
limit 1;
```

The newest row must show `model` = `claude-sonnet-5-5` (or the model set in `ANTHROPIC_MODEL`) and an empty
`error`. If `error` is set (for example `http 401` for a wrong key, or `timeout`), the reply was the fallback: fix
the cause and check again. The function logs (dashboard → **Edge Functions → chat → Logs**) show an
`anthropic_failed` event with the same error.

## Move the chat from DeepSeek to Claude

For a project that ran the DeepSeek chat. Keep `DEEPSEEK_API_KEY` until the very end, so the old function keeps
working if the deploy fails. On your computer, in the linked checkout, at the release that has the Claude chat:

1. Set the Anthropic key, without touching the DeepSeek one:

   ```sh
   printf 'Anthropic API key: '; read -rs ANTHROPIC_API_KEY; echo
   supabase secrets set ANTHROPIC_API_KEY="$ANTHROPIC_API_KEY"
   unset ANTHROPIC_API_KEY
   supabase secrets list
   ```

   The list now shows both `ANTHROPIC_API_KEY` and `DEEPSEEK_API_KEY`.
2. Deploy: `supabase functions deploy chat --use-api`, then `supabase functions list` shows `chat` as `ACTIVE`.
3. Check a real Claude reply as in "Check that chat answers with Claude" above. If it fails and cannot be fixed
   quickly, redeploy the previous release's function; it still finds `DEEPSEEK_API_KEY`.
4. Only once a real Claude reply is stored, remove the old secret:

   ```sh
   supabase secrets unset DEEPSEEK_API_KEY
   supabase secrets list
   ```
