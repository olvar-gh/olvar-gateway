# Developing olvar-gateway

Everything you need to work on this repository on your own computer: tools, the local stack, every check, the
generated types and the release rules. Setting up a real Pi and a hosted project is in [DEPLOY.md](DEPLOY.md),
daily operations are in [RUNBOOK.md](RUNBOOK.md).

## Tools

| Tool | Version | Used for |
|---|---|---|
| [uv](https://docs.astral.sh/uv/) | any recent | Python 3.13, the gateway and its tests |
| Docker | any recent | The dev broker and the local Supabase stack |
| Supabase CLI | 3.1.0 in CI | Local stack, pgTAP, generated types |
| Deno | 2.x | Edge Function tests and `deno lint` |
| shellcheck | any recent | The deploy scripts |

## Repository layout

| Path | Contents |
|---|---|
| `src/olvar_gateway/` | The gateway service: config, telemetry models, clock handling, SQLite outbox, uploader, MQTT client |
| `tests/` | Unit tests; `tests/e2e/` runs real processes against the dev broker and the local stack |
| `contracts/` | Telemetry schema with examples, and the agent contract shared with the dashboard |
| `supabase/migrations/`, `supabase/tests/` | Schema, mood, care days, schedule and their pgTAP tests |
| `supabase/functions/` | `chat`, `care-log`, `agent-tick` and the shared modules, each with Deno tests |
| `supabase/types/` | Generated TypeScript types, pinned by the dashboard |
| `supabase/seed.sql` | Local and test data only: owner, plant, device, gateway and synthetic readings |
| `deploy/` | Pi installer and updater, Mosquitto, systemd, journald and nftables files, installer test |
| `dev/compose.yml` | Mosquitto for local development |
| `tools/` | Fake ESP32, plant setup, the comment checker and its lint plugin |

## Local stack

The quick start in the [README](../README.md#quick-start) brings up the dev broker, the local Supabase stack, the
gateway and a fake ESP32.

- **Broker.** `dev/compose.yml` runs Mosquitto 2.0.22 on `127.0.0.1:1883` with password files and the same ACL
  pattern as the Pi. Every dev user, including `olvar-gateway` and `olvar-a1b2c3`, has the password `olvar-dev`.
  `OLVAR_DEV_MQTT_PORT` and `OLVAR_DEV_MQTT_PASSWORD` override the port and the password.
- **Seed.** `supabase db reset --local` applies all migrations and `supabase/seed.sql`: the owner
  `dev@olvar.local` (password `olvar-dev-password`), the plant Lily (`00000000-0000-4000-8000-0000000000b1`),
  the device `olvar-a1b2c3`, the gateway `olvar-gw` and synthetic readings. The seed never runs on a hosted
  project.
- **Gateway launcher.** `tests/e2e/gateway_main.py` runs the normal entry point with the clock sync flag file
  taken from `E2E_SYNC_FLAG`. A dev machine has no `/run/systemd/timesync/synchronized`, so plain
  `python -m olvar_gateway` would keep every reading in the outbox until a sync that never comes.

### Fake ESP32

`tools/fake_esp32.py` speaks the telemetry contract over MQTT with a simulated room around the sensors.

| Option | Default | Meaning |
|---|---|---|
| `--device-id`, `--password` | `olvar-fake`, required | MQTT user of the fake device |
| `--host`, `--port` | `127.0.0.1`, `1883` | Broker |
| `--interval` | `60` | Real seconds per reading |
| `--speed` | `1` | Simulated seconds per real second |
| `--count` | `0` | Readings to send, `0` sends forever |
| `--reboot-every` | `0` | Readings per boot, `0` never reboots |
| `--null-every`, `--dup-every`, `--garbage-every` | `7`, `5`, `11` | Failed sensor reads, duplicates and invalid payloads |
| `--soil-start`, `--seed` | `2000`, random | Starting soil value and random seed |

### Talk to the plant locally

The Edge Functions run locally without any provider key; every text is then the deterministic fallback. Create
the ignored env file with a local-only tick secret and serve the functions:

```sh
grep -v '^AGENT_TICK_SECRET=' supabase/functions/.env.example > supabase/functions/.env.local
echo 'AGENT_TICK_SECRET=local-tick-secret' >> supabase/functions/.env.local
supabase functions serve --env-file supabase/functions/.env.local
```

In another terminal, run one tick and send a chat message as the seed owner:

```sh
curl -s http://127.0.0.1:54321/functions/v1/agent-tick \
  -H 'x-agent-tick-secret: local-tick-secret' -H 'content-type: application/json' -d '{}'
KEY=$(supabase status -o env | sed -n 's/^PUBLISHABLE_KEY="\(.*\)"$/\1/p')
TOKEN=$(curl -s 'http://127.0.0.1:54321/auth/v1/token?grant_type=password' \
  -H "apikey: $KEY" -H 'content-type: application/json' \
  -d '{"email":"dev@olvar.local","password":"olvar-dev-password"}' \
  | python3 -c 'import json, sys; print(json.load(sys.stdin)["access_token"])')
curl -s http://127.0.0.1:54321/functions/v1/chat \
  -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"plant_id":"00000000-0000-4000-8000-0000000000b1","message":"How are you today?"}'
```

Leave provider keys out of local env files. `AGENT_TICK_ALLOW_NOW=true` lets a local tick pass a fixed `now`
(section 7.3 of the [agent contract](../contracts/agent.v1.md)). The pg_cron job stays idle locally because its
two Vault entries do not exist. The dashboard's live tests run against this same stack. Running `agent-tick`
directly with `deno run` is described in [its README](../supabase/functions/agent-tick/README.md).

### Stopping

```sh
supabase stop
docker compose -f dev/compose.yml down
```

## Checks

CI (`.github/workflows/ci.yml`) runs four jobs: gateway, database, Edge Functions and repository rules. The
commands, in the same order:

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

`uv run pytest` deselects the tests marked `e2e` and `supabase`. The last command must print nothing.

### Checks that are not in CI

Run these before a release.

End to end: real Mosquitto, the local Supabase stack, the gateway and a fake ESP32 as processes. It takes about
four minutes.

```sh
docker compose -f dev/compose.yml up -d
supabase start
uv run pytest -m "e2e or supabase"
```

Installer: `install.sh` and `update.sh` in a Debian Trixie arm64 container with systemd. It needs Docker and
shellcheck.

```sh
deploy/test/verify.sh
```

`python3 tools/no_comments.py --fix` removes comments from Python, TOML and YAML; SQL is report only. The rules
behind both comment checks are in [AGENTS.md](../AGENTS.md).

## Generated types

`supabase/types/database.types.ts` is generated from the migrations and committed, and the dashboard syncs a
pinned copy. After changing a migration, regenerate it against a freshly reset local stack:

```sh
supabase db reset --local
supabase gen types --lang typescript --local > supabase/types/database.types.ts
```

CI fails when the committed file differs from a fresh generation. CI pins the CLI to 3.1.0 because the output of
`gen types` can change between releases. When you upgrade the CLI, bump the version in the workflow and
regenerate in the same commit. Without a matching local CLI, `npx supabase@3.1.0 gen types --lang typescript --local`
gives the same output.

Applied migrations are never edited except to remove comment text. Prove such a change with
`supabase db reset --local`, `supabase test db --local` and a byte-identical `supabase gen types` result.

## Versions and releases

- The version lives in `pyproject.toml` and `src/olvar_gateway/__init__.py`, and a test keeps them equal. The
  gateway reports it in `gateways.version` with every heartbeat.
- A release is a git tag `v<version>` on `main`, for example `v0.2.0`, plus an entry in
  [CHANGELOG.md](../CHANGELOG.md).
- The Pi moves to a tag with `sudo deploy/update.sh v0.2.0`; see [Updating later](DEPLOY.md#updating-later).
- CI never deploys. A release with migrations ships in this order: migrations, then Edge Functions and secrets,
  then the dashboard web export and iOS build.
