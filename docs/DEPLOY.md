# Deploying Olvar: Supabase + Raspberry Pi gateway

This guide takes you from nothing to readings arriving in Supabase. Do the steps in order and copy the commands
exactly. Text in `<angle brackets>` is a value you replace, without the brackets.

- **Part A** runs on your own computer (Mac, Linux or Windows with WSL). It sets up the hosted Supabase project.
- **Part B** runs on the Raspberry Pi 3B, over SSH. The Pi only runs the gateway and the MQTT broker: no desktop,
  no kiosk, no Docker.
- **Part C** verifies the agent on your computer before you publish the dashboard.

For an existing project, start at [Updating later](#updating-later). Keep the current database, owner and plant.
Daily operations (logs, updates, passwords, replacing a device) are in [RUNBOOK.md](RUNBOOK.md).

## What you need

- A Supabase account and an organization to create the project in.
- Optional providers for Agent space. Claude uses a funded Anthropic account, iOS push uses an Apple Developer
  account and Web Push key generation uses Node.js with npm. The backend runs without these providers.
- A Raspberry Pi 3B, a good microSD card (16 GB or more, A1/A2 class), the official 5 V 2.5 A power supply.
- The ESP32 plant sensor, flashed with the Olvar firmware, and a USB cable to read its serial log.
- On your computer: `git`, and a terminal.

Write these down somewhere safe as you go (a password manager is ideal). None of them ever goes into git.

| Name | Where it comes from |
|---|---|
| Database password | Step A2 |
| Project ref (20 lowercase letters) | Step A2 |
| Project URL `https://<project-ref>.supabase.co` | Step A2 |
| Secret key `gateway` (`sb_secret_…`) | Step A3 |
| Owner email and password (your dashboard login) | Step A7 |
| Agent tick secret | Step A6, also used in Vault |
| Anthropic API key and push keys (optional) | Step A6 |
| MQTT password for `olvar-gateway` | Step B5 |
| MQTT password for the ESP32 | Step B9 |

---

## Part A: Supabase (on your computer)

### A1. Install the Supabase CLI (version 3)

macOS (with Homebrew):

```sh
brew install supabase/tap/supabase
supabase --version
```

On Linux or WSL, follow https://supabase.com/docs/guides/cli/getting-started and then run `supabase --version`.

The version must start with `3.`. If it starts with `2.`, run `brew upgrade supabase` (or reinstall).

In CLI v3, database commands work on your *local* copy unless you add `--remote`. Every command below that
changes the hosted project asks "Do you want to continue?" with **No** as the default: type `y` and press Enter.

### A2. Create the project in your organization

1. Open https://supabase.com/dashboard and sign in.
2. Click **New project**.
3. **Organization:** choose your organization.
4. **Project name:** `olvar`.
5. **Database password:** click **Generate a password**, copy it and save it.
6. **Region:** the one closest to you.
7. Plan: **Free**.
8. Under **Security options**, make sure **Automatically expose new tables** is **off**.
9. Click **Create new project** and wait until the dashboard says the project is ready (1–2 minutes).
10. Open **Project Settings → General** and copy the **Project ID**. This is your *project ref*.
    Your *project URL* is `https://<project-ref>.supabase.co`.

### A3. Create the secret key for the Pi

1. Open **Project Settings → API Keys**.
2. Under **Secret keys**, click **Add new secret key**.
3. Name: `gateway`. Create it.
4. Click the eye icon, copy the key (it starts with `sb_secret_`) and save it.

This key bypasses all row security. It goes only into the Pi's `/etc/olvar-gateway/gateway.env`, never into the
dashboard app, a chat message or git.

### A4. Get the code and link it to the project

```sh
git clone https://github.com/olvar-gh/olvar-gateway.git
cd olvar-gateway
git -c advice.detachedHead=false checkout v0.2.0     # the newest release tag; see CHANGELOG.md
supabase login
```

`supabase login` opens a browser window; approve it. Then check that the CLI sees your project in your
organization:

```sh
supabase orgs list
supabase projects list
```

Find the row named `olvar` whose organization is yours, and use its reference id:

```sh
supabase link --project-ref <project-ref>
```

When it asks for the database password, paste the one from A2.

### A5. Create the database (migrations)

First see what will be applied, without changing anything:

```sh
supabase db push --remote --dry-run
```

You should see every file in `supabase/migrations`, from `20261116000100_core.sql` to the newest one
(`20261214001200_agent_care_day_backlog_and_owner.sql` in v0.2.0). Now apply them:

```sh
supabase db push --remote
```

Answer `y`. Then check that every migration shows in the **Remote** column:

```sh
supabase migration list --remote
```

`db push` never runs `supabase/seed.sql`, so no test users or fake readings reach your project. The peace lily
profile is created by a migration, so it is there now.

### A6. Deploy the functions and configure the agent

Run these from the linked v0.2.0 checkout after A5. Keep `supabase/config.toml` in place. Only `agent-tick`
uses `verify_jwt = false`. It authenticates the scheduler with `x-agent-tick-secret` and returns 401 until
configured. Both owner endpoints require a signed-in user's JWT and check access to the plant.

```sh
supabase functions deploy chat --use-api
supabase functions deploy care-log --use-api
supabase functions deploy agent-tick --use-api
supabase functions list
```

Confirm that all three functions are `ACTIVE`. Before adding the Vault entries, pause the new schedule in
the project's **SQL Editor**. The migration creates the job, which makes no requests while either entry is
missing. Pausing lets you check the first request yourself.

```sql
select cron.alter_job(jobid, active := false)
from cron.job where jobname = 'olvar-agent-tick';
```

#### Set Edge Function secrets

Use the project's [Edge Function Secrets](https://supabase.com/docs/guides/functions/secrets) page.
Enter each name and value, then save. Keep existing working keys on upgrade. Store private values in your
password manager. Never upload the Pi's `.env`, paste keys into saved SQL or set `AGENT_TICK_ALLOW_NOW`
on a hosted project.

1. **Scheduler.** Generate 32 random bytes as hex with `openssl rand -hex 32` in a private terminal.
   Save the result as `AGENT_TICK_SECRET`. You will use the same value in Vault.
2. **Claude (optional).** In the [Anthropic Console](https://console.anthropic.com), create an API key
   for Olvar and save it as `ANTHROPIC_API_KEY`. Leave `ANTHROPIC_MODEL` unset for the default
   `claude-sonnet-5-5`. Without a key, or if a call fails, the functions save fallback text.
3. **APNs (optional).** Enable Push Notifications for the dashboard's App ID. In Apple Developer,
   open **Certificates, Identifiers & Profiles → Keys → +**. Name the key, enable Apple Push Notification
   service, choose **Configure**, select the environment and scope, and include the dashboard bundle ID
   for a topic-specific key. Confirm and download the `.p8` once. Keep it safe. See
   [Apple's key instructions](https://developer.apple.com/help/account/keys/create-a-private-key/).
   Set all five values together.

   | Secret | Value |
   |---|---|
   | `APNS_KEY_ID` | Key ID from the new key |
   | `APNS_TEAM_ID` | Team ID from Apple Developer membership details |
   | `APNS_PRIVATE_KEY` | Entire PEM from the `.p8`, including both boundary lines. Literal `\n` between lines also works |
   | `APNS_TOPIC` | Signed app bundle ID, default `app.olvar.dashboard` |
   | `APNS_ENV` | `sandbox` for development tokens or `production` for distribution tokens. Match the key and app entitlement |

4. **Web Push (optional).** Run the [web-push CLI](https://github.com/web-push-libs/web-push#command-line)
   once per environment in a private terminal. Keep the pair across deploys.

   ```sh
   npx web-push generate-vapid-keys --json
   ```

   Copy `publicKey` into `VAPID_PUBLIC_KEY` and `privateKey` into `VAPID_PRIVATE_KEY` as returned (base64url).
   Set `VAPID_SUBJECT` to a monitored `mailto:` address or an HTTPS contact URL. Only the public key goes into
   the dashboard as `EXPO_PUBLIC_VAPID_PUBLIC_KEY`.

Run `supabase secrets list` to check the names. Supabase supplies its own project URL and API keys.
If a push channel lacks credentials, the tick skips that channel and keeps the message in chat.

#### Configure the two Vault entries

In the same project's **Vault**, add the following named secrets. If a name already exists, verify or update
that entry in place. [Supabase Vault](https://supabase.com/docs/guides/database/vault) stores these separately
from Edge Function secrets.

| Vault name | Value |
|---|---|
| `olvar_agent_tick_url` | `https://<project-ref>.supabase.co/functions/v1/agent-tick` using the project ref from A2 |
| `olvar_agent_tick_secret` | Exact value of `AGENT_TICK_SECRET`, without quotes or a newline |

Check the URL carefully before sending the shared secret. Leave the job paused until Part C. On a new install
continue with A7 and Part B so the first tick has a plant to process. On upgrade go straight to Part C.

### A7. Create the owner account and close sign-ups

1. Dashboard → **Authentication → Users → Add user → Create new user**.
2. Enter your email and a strong password, tick **Auto Confirm User**, click **Create user**.
   This is the login you will use in the Olvar app.
3. Dashboard → **Authentication → Sign In / Providers**: turn **Allow new users to sign up** **off** and save.

The plant and the device are created, and the gateway is given to this account, in step B8, once you know the
ESP32's device id.

---

## Part B: Raspberry Pi (over SSH)

### B1. Flash the SD card

1. Install **Raspberry Pi Imager** from https://www.raspberrypi.com/software/ and start it.
2. **Device:** Raspberry Pi 3.
3. **Operating system:** Raspberry Pi OS (other) → **Raspberry Pi OS Lite (64-bit)**.
4. **Storage:** your microSD card.
5. When it offers to customise the settings, choose **Edit settings**:
   - Hostname: `olvar-gw`
   - Username and password: pick your own (this guide writes `<pi-user>`)
   - Wireless LAN: your Wi-Fi name and password, and your country (skip if you use Ethernet)
   - Locale: your time zone and keyboard layout
   - **Services:** enable **SSH** with password authentication
6. Write the card, put it in the Pi and power it on. The first boot takes a few minutes.

### B2. Connect and update

From your computer:

```sh
ssh <pi-user>@olvar-gw.local
```

Type `yes` at the fingerprint question, then your Pi password. If `olvar-gw.local` is not found, look up the Pi's IP
address in your router and use `ssh <pi-user>@<pi-ip>`.

On the Pi:

```sh
sudo apt update
sudo apt full-upgrade -y
sudo reboot
```

Wait a minute and reconnect with the same `ssh` command.

In your router's settings, give the Pi a **DHCP reservation** (a fixed IP address). The ESP32 will connect to it.

### B3. Download the gateway

On the Pi, clone the repo and switch to the release tag (v0.2.0), so the Pi runs exactly
the code that matches the migrations you pushed in A5:

```sh
sudo apt install -y git
git clone https://github.com/olvar-gh/olvar-gateway.git ~/olvar-gateway
git -C ~/olvar-gateway -c advice.detachedHead=false checkout v0.2.0
```

Use the same tag as on your computer in A4.

### B4. Install

```sh
cd ~/olvar-gateway
sudo deploy/install.sh
```

This takes 5–10 minutes on a Pi 3B. It installs Python, Mosquitto and nftables; creates the `olvar` system user,
the program in `/opt/olvar-gateway`, the settings file `/etc/olvar-gateway/gateway.env`, the systemd service, a
50 MB log cap, and a firewall rule that allows MQTT (port 1883) only from your home network.

It ends with **"Not started yet. Next:"**. That is expected: the next steps create the passwords.

If it stops with *could not detect the LAN subnet*, run it again with your network, for example
`sudo OLVAR_LAN_SUBNET=192.168.1.0/24 deploy/install.sh`.

### B5. MQTT user for the gateway (creates the password file)

The gateway logs in to Mosquitto as `olvar-gateway`. Choose a long password and save it.

`mosquitto_passwd -c` *creates* the password file and **erases any users already in it**, so it may only be used
when the file does not exist yet. This command checks that for you; paste it as one block:

```sh
if sudo test -f /etc/mosquitto/passwd; then
  sudo mosquitto_passwd /etc/mosquitto/passwd olvar-gateway
else
  sudo mosquitto_passwd -c /etc/mosquitto/passwd olvar-gateway
fi
sudo chown mosquitto:mosquitto /etc/mosquitto/passwd
sudo chmod 0600 /etc/mosquitto/passwd
```

Type the password twice. From now on, never use `-c` again. `mosquitto_passwd` prints *"owner is not root"*
warnings because the file belongs to `mosquitto`; that is the owner the broker requires, so ignore them.

### B6. Fill in the gateway settings

```sh
sudo nano /etc/olvar-gateway/gateway.env
```

Change these three lines (leave the others as they are):

```
SUPABASE_URL=https://<project-ref>.supabase.co
SUPABASE_SECRET_KEY=<the sb_secret_… key from A3>
MQTT_PASSWORD=<the olvar-gateway password from B5>
```

Save with **Ctrl+O**, Enter, and exit with **Ctrl+X**. Check the settings:

```sh
sudo -u olvar bash -c 'set -a; . /etc/olvar-gateway/gateway.env; /opt/olvar-gateway/venv/bin/python -m olvar_gateway --check-config'
```

It must end with `config ok`. Otherwise it lists what to fix.

### B7. Find the ESP32's device id

Connect the ESP32 to your computer with USB and open its serial monitor (see the firmware README). The boot log
shows the `device_id` (the serial command `status` prints it too), for example `olvar-a1b2c3`. Write it down; this guide calls it `<device-id>`.

### B8. Create the plant and the device, and claim the gateway, in Supabase

On the Pi, in `~/olvar-gateway`. Use the owner email from A7, the device id from B7, and your time zone as an IANA
name such as `Europe/Berlin`, `America/New_York` or `Asia/Seoul` (run `timedatectl` to see the Pi's):

```sh
cd ~/olvar-gateway
sudo /opt/olvar-gateway/venv/bin/python tools/setup_plant.py \
  --env-file /etc/olvar-gateway/gateway.env \
  --owner-email <owner-email> \
  --device-id <device-id> \
  --timezone <Area/City>
```

It also makes you the owner of this gateway: it reads `GATEWAY_ID` from the env file (`olvar-gw` unless you
changed it) and sets the owner of that row in `gateways`. Without this the dashboard shows the gateway as "not
seen yet" even though it is running, because only the owner may read the row. The output ends its summary with
`gateway: olvar-gw (owned by <owner-email>)`. The gateway's own heartbeat never touches the owner.

Optional: `--nickname Lily` and `--location "Living room window"`. You can run it again safely; it keeps the
same plant, the device's calibration and the gateway's heartbeat values. Possible errors:

- *migrations are missing* or *profile 'spathiphyllum' is missing*: do step A5 again.
- *no user with email …*: do step A7 (check the spelling).
- *gateway olvar-gw already belongs to another user*: this `GATEWAY_ID` is used by another account in the
  project. Give this Pi its own `GATEWAY_ID` in `/etc/olvar-gateway/gateway.env`, restart the gateway and run the
  command again.
- *unknown timezone*: use a name from the list at https://en.wikipedia.org/wiki/List_of_tz_database_time_zones.

### B9. MQTT user for the ESP32

Choose a password for the ESP32 and save it. The file exists now, so there is **no `-c`**:

```sh
sudo mosquitto_passwd /etc/mosquitto/passwd <device-id>
sudo chown mosquitto:mosquitto /etc/mosquitto/passwd
sudo chmod 0600 /etc/mosquitto/passwd
```

### B10. Start everything

```sh
sudo systemctl restart mosquitto olvar-gateway
systemctl status mosquitto olvar-gateway --no-pager
```

Both must show `active (running)` in green. Watch the gateway log (press **Ctrl+C** to stop watching):

```sh
journalctl -u olvar-gateway -f
```

You should see `mqtt connected` and `gateway olvar-gw started`, and no `heartbeat failed` line after the first
minute. `timedatectl` should say `System clock synchronized: yes`.

### B11. Point the ESP32 at the Pi

In the ESP32's setup (see the firmware README), enter:

| Setting | Value |
|---|---|
| Broker host | the Pi's reserved IP from B2 (or `olvar-gw.local`) |
| Port | `1883` |
| Username | `<device-id>` |
| Password | the ESP32 password from B9 |

**Sensor placement:**

- BH1750 at leaf height, facing the window.
- SHT31 (or the DHT11 fallback) out of direct sun and away from the wet soil surface.

### B12. Check that readings arrive

Within two minutes of the ESP32 starting:

```sh
sudo -u olvar /opt/olvar-gateway/venv/bin/python -m olvar_gateway status
```

`queue_depth` stays near 0 and `last_error` is `none`. In the Supabase dashboard, **Table Editor → readings**
shows new rows, **devices** shows your device as `online`, and **gateways** shows `olvar-gw` with your user id in
`owner_id` and a `last_seen_at` from the last five minutes.

Continue on your computer with Part C.

---

## Part C. Verify the agent and release the dashboard

### C1. Run one manual tick

A tick processes **all eligible plants** and can write real messages, call Claude and send notifications. In the
project's **SQL Editor**, as the job owner, run the same dispatcher as cron. This checks both Vault entries
and the HTTP authentication path without putting credentials in the query.

```sql
select agent_cron.agent_tick_dispatch() as request_id;
```

A null ID means a Vault value is missing or empty. Otherwise copy the numeric ID. Run the next query
**separately** so the dispatch commits and pg_net can start the POST. If there is no row yet, repeat the
response query for the same ID. The request timeout is 120 seconds.

```sql
select status_code, timed_out, error_msg, content
from net._http_response where id = <request-id>;
```

Look for HTTP 200, the expected `plants` count and an empty `errors` array. Plants without a device drop
out of the count once they have messages. Check `sent` and `skipped`.
An empty `sent` is normal during quiet hours or when nothing is due. `pushed` counts deliveries per message.
Resolve a 401 by checking the two copies of the tick secret and the function's JWT setting. See
[RUNBOOK.md](RUNBOOK.md) for other failures.

### C2. Enable scheduling and publish the clients

After a successful manual tick, enable the five-minute job and check its state.

```sql
select cron.alter_job(jobid, active := true)
from cron.job where jobname = 'olvar-agent-tick';
select schedule, active from cron.job where jobname = 'olvar-agent-tick';
```

Expect `*/5 * * * *` and `true`. Check the next scheduled invocation in the function logs.
Then deploy the matching **olvar-dashboard** web export and iOS build. Pin its database types to this
gateway revision, use the same Supabase project URL and publishable key, and set the public VAPID key
before exporting web if enabled. See the [dashboard deployment guide](https://github.com/olvar-gh/olvar-dashboard/blob/main/docs/DEPLOY.md).
Sign in as the owner, check that earlier messages are visible and send a chat message. Verify Claude separately
with the runbook if enabled. On a new installation, calibrate the soil probe after setup.

**Soil calibration:** in the dashboard's Soil calibration screen,

- capture the dry value when the plant needs water (top 2–3 cm of soil dry);
- capture the wet value after a full watering has drained.

---

## Updating later

Releases are git tags such as `v0.2.0`. [CHANGELOG.md](../CHANGELOG.md) says what each one changes and whether it
has database migrations.

**Apply database changes before updating any clients or the Pi.** A new gateway may write a column that only a new migration
creates. Until that migration is on the project, every device update fails (the gateway retries and backs off) and
readings slow down. So, for every release:

1. **On your computer**, in the checkout linked to the project (A4):

   ```sh
   cd olvar-gateway
   git fetch --tags
   git -c advice.detachedHead=false checkout <tag>
   supabase db push --remote --dry-run     # lists only the migrations this release adds
   supabase db push --remote               # answer y
   supabase migration list --remote        # every migration shows in the Remote column
   ```

   For **v0.1.0 to v0.2.0**, expect `20261214000100_agent_core.sql`, `20261214000200_agent_mood_care.sql`,
   `20261214000300_agent_cron.sql`, `20261214000400_agent_fixes.sql`, `20261214000500_agent_retries_and_timing.sql`,
   `20261214000600_agent_care_day_reopening.sql`, `20261214000700_agent_link_and_reminder_retention.sql`,
   `20261214000800_agent_care_day_finality.sql`, `20261214000900_agent_care_day_plant_removal_and_link_seal.sql`
   `20261214001000_agent_care_day_backfill_and_delete_locks.sql`, `20261214001100_agent_care_day_own_clock.sql` and
   `20261214001200_agent_care_day_backlog_and_owner.sql`.
   These backfill old messages and settings in place. The last five migrations make completed plant-local care
   days final. Nightly retention and changes to calibration, timezone, thresholds, profile, preset or sensor
   links, including a plant's first sensor link, save pending days with their original inputs. The database
   also saves pending days before storing late readings and before stored readings are changed or deleted.
   A repeated local date keeps its saved result. A finished day is evaluated as of its own local midnight:
   readings recorded after it, the time of the request and the sensor's online or offline status do not
   change it.
   Only deleting the plant removes saved days. The unfinished day uses the current sensor and settings.
   A change of the plant's or the sensor's owner also saves pending days first.
   The last migration saves every finished day since each plant was created, so `db push` runs longer than
   usual: about 8 seconds per plant for 90 days of one-minute readings on the local stack, more on a small
   hosted instance. It sets its own 30 minute statement timeout and holds the care locks, so the nightly job
   and late readings wait for it. Let it finish; the first care overview afterwards is fast.
   Never reset the hosted database or load the local seed. After the migrations, follow **A6** for all
   three functions, secrets and Vault, then **C1 and C2** for verification and the dashboard release.
   Keep the owner and device already registered. For subsequent upgrades, pause an active job before changing the functions
   or their credentials (see [RUNBOOK.md](RUNBOOK.md)).

2. **On the Pi:**

   ```sh
   cd ~/olvar-gateway
   sudo deploy/update.sh <tag>
   ```

   Without a tag it lists the newest ones. It checks out the tag, re-runs `install.sh` (pinned dependencies,
   config files) and restarts the gateway. Your `gateway.env` and MQTT passwords are kept. The output includes a
   line such as `olvar-gateway 0.2.0 (v0.2.0)`: the installed version and the tag.

3. **Check:** `sudo -u olvar /opt/olvar-gateway/venv/bin/python -m olvar_gateway status` shows `last_error: none`,
   and within five minutes the `gateways` row shows the new `version`.

### The first tagged update (to v0.1.0)

A Pi installed before v0.1.0 was cloned on the `main` branch and has never seen a tag. Move it to the tag once;
from then on it always sits on a tag:

1. On your computer, push the migrations as in step 1 above, with `<tag>` = `v0.1.0`. v0.1.0 adds
   `20261120000200_device_climate_sensor.sql` (the `devices.climate_sensor` column); the dry run must list it.
2. On the Pi:

   ```sh
   cd ~/olvar-gateway
   git status --short --untracked-files=no      # must print nothing; update.sh refuses local changes
   ls deploy/update.sh                          # missing on very old clones: run "git pull --ff-only" first
   sudo deploy/update.sh v0.1.0
   git describe --tags                          # v0.1.0
   ```

3. Check as in step 3 above: `gateways.version` is `0.1.0`. Once the ESP32 runs firmware that sends the sensor
   name, `devices.climate_sensor` shows `sht31` or `dht11`; with older firmware it stays empty (null).

If `update.sh` stops with *no tag named v0.1.0*, the tag is not published yet; wait for the release.

### Other fixes after an update

If the dashboard shows the gateway as "not seen yet" although `journalctl -u olvar-gateway` shows no
`heartbeat failed`, the gateway has no owner (installs set up before `setup_plant.py` claimed it). Run step B8
again with the same values; it changes nothing else.
