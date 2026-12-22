<div align="center">

# olvar-gateway

Raspberry Pi gateway and Supabase backend for Olvar, the houseplant you can talk to. Bridges MQTT sensor data to Postgres and answers as the plant with Claude.

[![CI](https://github.com/olvar-gh/olvar-gateway/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/olvar-gh/olvar-gateway/actions/workflows/ci.yml) [![License: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE) [![Python 3.13](https://img.shields.io/badge/Python-3.13-3776AB?logo=python&logoColor=white)](pyproject.toml) [![Supabase CLI 3.1.0](https://img.shields.io/badge/Supabase_CLI-3.1.0-3ECF8E?logo=supabase&logoColor=white)](.github/workflows/ci.yml) [![Deno 2](https://img.shields.io/badge/Deno-2.x-000000?logo=deno&logoColor=white)](deno.json)

</div>

Olvar turns a houseplant into someone you can talk to. A small sensor in the pot measures soil moisture, light,
temperature and humidity, and the plant tells you how it feels, asks for water and answers your questions.
This repository contains the Raspberry Pi service that uploads readings to Supabase and the backend that
gives the plant its mood, its care history and its voice.

## Highlights

- **Offline buffering.** The gateway saves validated readings in SQLite and retries uploads after outages.
  A full outbox drops the oldest rows. Readings older than 89 days move to the dead-letter table.
- **A plant with a mood.** Postgres turns live readings and species thresholds into one mood, such as thriving,
  thirsty, too cold, needs light or offline, that every client shows the same way.
- **Care that counts.** Log watering and other care from the chat; care days, a streak and the next watering
  estimate are computed in SQL, and a finished day never changes afterwards.
- **It speaks first.** Every five minutes the agent checks for prompts, check-ins, reminders and summaries
  due in the plant's time zone. It respects quiet hours and skips push channels without credentials.
- **It answers as the plant.** Claude uses recent readings and care history to answer in the first person.
  Quick replies suggest what to ask next. Without an Anthropic key, the plant uses built-in replies.
- **Private plant data.** Row-level security limits access to each owner's plants, readings and conversations.
  All signed-in users can read the shared species presets.

## How the pieces fit

```mermaid
flowchart LR
  subgraph home [Home network]
    fw["ESP32 sensor node<br/>olvar-firmware"] -- "MQTT, once a minute" --> gw["Raspberry Pi gateway<br/>olvar-gateway"]
  end
  gw -- "HTTPS" --> sb["Supabase<br/>Postgres and Edge Functions"]
  sb <--> ai["Claude"]
  sb <--> app["Web and iOS app<br/>olvar-dashboard"]
  classDef current stroke-width:4px
  class gw current
```

| Repository | Role |
|---|---|
| [olvar-firmware](https://github.com/olvar-gh/olvar-firmware) | ESP32 sensor node that reads soil, light, temperature and humidity and publishes them over MQTT |
| **olvar-gateway** (this repository) | Raspberry Pi bridge with a durable outbox, plus the Supabase schema, Edge Functions and plant agent |
| [olvar-dashboard](https://github.com/olvar-gh/olvar-dashboard) | Expo app for desktop web and iOS, built around one conversation with the plant |

Inside this repository, Mosquitto and the `olvar-gateway` Python service run on the Pi. In Supabase, the
[`chat`](supabase/functions/chat), [`care-log`](supabase/functions/care-log) and
[`agent-tick`](supabase/functions/agent-tick) Edge Functions share their logic in
[`_shared`](supabase/functions/_shared), and [`supabase/migrations`](supabase/migrations) holds the schema, mood,
care day rules and the five-minute schedule.

## Quick start

No hardware needed: a local broker, the local Supabase stack and a fake ESP32 stand in for the real thing.
You need [uv](https://docs.astral.sh/uv/), Docker and the [Supabase CLI](https://supabase.com/docs/guides/local-development/cli/getting-started) 3.x.

1. Clone and install.

   ```sh
   git clone https://github.com/olvar-gh/olvar-gateway.git
   cd olvar-gateway
   uv sync --locked
   ```

2. Start Mosquitto and Supabase with the seed owner, plant and device.

   ```sh
   docker compose -f dev/compose.yml up -d
   supabase start
   supabase db reset --local
   ```

3. Point the gateway at both.

   ```sh
   cp .env.example .env
   supabase status -o env | sed -n 's/^SECRET_KEY=/SUPABASE_SECRET_KEY=/p' >> .env
   echo 'MQTT_PASSWORD=olvar-dev' >> .env
   ```

4. Run the gateway in one terminal.

   ```sh
   set -a; . ./.env; set +a
   E2E_SYNC_FLAG=$(mktemp) uv run python tests/e2e/gateway_main.py
   ```

5. Run a fake ESP32 in a second terminal. It sends three readings, two seconds apart.

   ```sh
   uv run python tools/fake_esp32.py --device-id olvar-a1b2c3 --password olvar-dev --interval 2 --speed 60 --count 3
   ```

6. Check the outbox in the second terminal. Once the uploads finish, expect `queue_depth: 0` and
   `dead_letters: 0`. Open `public.readings` in local [Studio](http://127.0.0.1:54323) to confirm the three new rows.

   ```sh
   set -a; . ./.env; set +a
   uv run python -m olvar_gateway status
   ```

> [!NOTE]
> The launcher in step 4 exists because a laptop has no systemd clock sync flag. A plain
> `python -m olvar_gateway` would hold every reading until a clock sync that never comes. The seed owner is
> `dev@olvar.local` with password `olvar-dev-password`; [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md#talk-to-the-plant-locally)
> shows how to serve the Edge Functions and chat with the plant locally without any provider key.

## Configuration

The gateway reads its settings from the environment: `.env` locally, `/etc/olvar-gateway/gateway.env` on the Pi.

| Variable | Default | Purpose |
|---|---|---|
| `SUPABASE_URL` | required | Project URL, `http://127.0.0.1:54321` locally |
| `SUPABASE_SECRET_KEY` | required | Secret key named `gateway` (`sb_secret_...`), never a publishable key |
| `MQTT_HOST`, `MQTT_PORT` | required, `1883` | Mosquitto on the LAN |
| `MQTT_USERNAME`, `MQTT_PASSWORD` | `olvar-gateway`, required | The gateway's own MQTT user |
| `OUTBOX_PATH` | `/var/lib/olvar-gateway/outbox.db` | Durable SQLite outbox |
| `OUTBOX_MAX_ROWS` | `100000` | Outbox size; beyond it the oldest rows are dropped |
| `GATEWAY_ID`, `LOG_LEVEL` | `olvar-gw`, `INFO` | Heartbeat row id and log level |

The Edge Functions are configured with secrets, all optional except the scheduler's. They are listed with their
effect in section 10 of the [agent contract](contracts/agent.v1.md).

| Secret | Without it |
|---|---|
| `ANTHROPIC_API_KEY` (`ANTHROPIC_MODEL` defaults to `claude-sonnet-5-5`) | The plant answers with deterministic text |
| `AGENT_TICK_SECRET` and two Vault entries | The five-minute job stays idle |
| `APNS_*` | No iOS push, the conversation still updates |
| `VAPID_*` | No Web Push, the conversation still updates |

> [!IMPORTANT]
> In production the order is fixed: apply the migrations, then deploy the Edge Functions and their secrets, then
> release the dashboard. CI never deploys. [docs/DEPLOY.md](docs/DEPLOY.md) walks through a Raspberry Pi 3B on
> Raspberry Pi OS Lite 64-bit and a hosted Supabase project step by step.

## Development

CI runs these checks on pull requests and pushes to `main`.

```sh
uv sync --locked
uv run ruff check .
uv run ruff format --check .
uv run mypy
uv run pytest
supabase start
supabase db reset --local
supabase test db --local
supabase gen types --lang typescript --local | diff -u supabase/types/database.types.ts -
deno test --allow-net=127.0.0.1 supabase/functions tools/lint
deno check supabase/functions tools/lint
deno lint
shellcheck deploy/*.sh deploy/test/*.sh
python3 tools/no_comments.py
git grep -I -n -F -e $'\xe2\x80\x94' -e $'\xc2\xb7'
```

The last command must print nothing. End to end tests, the installer test, generated types and releases are
covered in [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md).

## Documentation

| Document | What it covers |
|---|---|
| [docs/DEPLOY.md](docs/DEPLOY.md) | Hosted Supabase and Raspberry Pi setup, and every later update |
| [docs/RUNBOOK.md](docs/RUNBOOK.md) | Daily operations: health checks, passwords, keys, replacing the sensor, pausing the agent |
| [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md) | Local stack, all checks, generated types, versions and releases |
| [contracts/agent.v1.md](contracts/agent.v1.md) | Agent contract shared with the dashboard: tables, moods, care days, Edge Functions, push |
| [contracts/telemetry.v1.schema.json](contracts/telemetry.v1.schema.json) | MQTT telemetry schema shared with the firmware, with [examples](contracts/examples) |
| [docs/PLAN.md](docs/PLAN.md) | Design decisions, research and the original plan |
| [CHANGELOG.md](CHANGELOG.md) | What each release changed |

## Project status and contributing

Olvar is a personal project built around one peace lily, one sensor and one gateway, so it is not packaged as a
general product. Everything you need to build your own is public in the three repositories, from the wiring to
the app. Build one for your own plant, open an issue when something is unclear or broken, and send pull requests.

Repository rules: no comments in code or configuration, and no em dashes or middle dots in any tracked text.
CI enforces both; the full text is in [AGENTS.md](AGENTS.md).

## License

[MIT](LICENSE)
