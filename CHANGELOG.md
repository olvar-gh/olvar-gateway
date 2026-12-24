# Changelog

All notable changes to olvar-gateway. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/)
and versions follow [Semantic Versioning](https://semver.org/). Each release is a git tag `v<version>`.

## [Unreleased]

### Changed

- CI type-checks the gateway package with mypy in strict mode.
- The plan drops its shipped task breakdown, outdated repository layout and original setup steps; DEPLOY.md now
  carries the sensor placement and soil calibration guidance.

## [0.2.0] - 2026-12-22

Agent space brings care and sensor updates into the plant conversation. Apply the additive migrations
(`20261214000100_agent_core.sql`, `20261214000200_agent_mood_care.sql`, `20261214000300_agent_cron.sql`,
`20261214000400_agent_fixes.sql`, `20261214000500_agent_retries_and_timing.sql`,
`20261214000600_agent_care_day_reopening.sql`, `20261214000700_agent_link_and_reminder_retention.sql`,
`20261214000800_agent_care_day_finality.sql`, `20261214000900_agent_care_day_plant_removal_and_link_seal.sql`,
`20261214001000_agent_care_day_backfill_and_delete_locks.sql`, `20261214001100_agent_care_day_own_clock.sql` and
`20261214001200_agent_care_day_backlog_and_owner.sql`),
deploy all three Edge Functions and configure the scheduler before shipping the dashboard. See
[DEPLOY.md](docs/DEPLOY.md) and the [agent contract](contracts/agent.v1.md). Existing readings and chats
remain available. The MQTT contract and firmware are unchanged.

### Added

- Plant mood, care history and streaks, per-plant settings, reminders, insights and a read cursor for chat.
- `care-log` records one or more care actions with a conversation event and a thank-you, or schedules a reminder.
- `agent-tick` checks plants every five minutes for welcomes, mood changes, check-ins, reminders, morning
  summaries and weekly insights. Quiet hours and schedules use each plant's local time.
- Optional APNs and Web Push delivery for proactive messages, with owner preferences and subscription management.

### Changed

- Push notifications use the category `CARE_PROMPT_REMIND` when a care card has a remind time, so iOS can offer
  "Remind me later"; Web Push keeps high urgency for both care prompt categories.
- agent-tick rechecks quiet hours after each slow model call and holds needs for the morning summary instead of
  writing into quiet hours; local wall times after a daylight saving change resolve to the right instant.
- Weekly insights claim faster drying on bright days only with a real light contrast, and a watering rhythm only
  from distinct watering days.
- Quiet times reject `24:00`. Reminder requests are idempotent. A daily job removes retry keys older than seven days.
- Completed plant-local care days are final. Nightly retention and changes to calibration, timezone, thresholds,
  profile, preset or sensor links, including a plant's first sensor link, save pending days with their original
  inputs. The database saves pending days before storing late readings and before stored readings are changed
  or deleted. Repeated dates keep their saved results. The unfinished day uses only the current settings and
  linked sensor.
- A finished care day is evaluated as of its own local midnight, so its preview and its saved record agree at any
  time and in any order. Readings recorded after that midnight, the time of the request and the sensor's online or
  offline status no longer change it. The gateway's status upsert takes no care lock.
- The upgrade saves every finished, unsaved care day of every existing plant, so the first care overview after
  deploying no longer evaluates months of history and times out. Changing the owner of a plant or of its sensor
  saves pending days first, so the owner's preview of a finished day no longer depends on who can see the sensor.
  The service role may run `apply_retention()` for the recovery steps in the runbook.
- Only deleting a plant or its owner account removes the plant's saved days. Both paths take the retention
  lock before locking plant rows to avoid a deadlock with nightly retention.
- agent-tick checks quiet hours once more right before a push is handed to APNs or Web Push and holds the need for
  the morning summary when quiet hours began in the meantime; an outage that settles after the morning summary
  still produces one alert.
- CI checks code and configuration for comments with `deno lint` and `tools/no_comments.py`.
- `chat` includes mood and recent care in replies and suggests quick actions. The request, reply envelope and
  rate limits stay compatible. All three functions have deterministic text when Claude is unavailable.
- CI runs Deno tests across all functions and shared code, including stubbed push delivery.

### Fixed
- New SQLite outbox and dead-letter tables omit SQL comments without changing their columns.
- The Python checker requires static SQL and flags `--` and `/*` even inside quoted SQL text.
  Pass values containing these markers as bound parameters.
- The checker resolves class-private names in SQL statements and preserves Python UTF-8 byte
  order marks under `--fix`. Files it cannot decode or parse fail the check without stopping the scan.
- Plant replies and fallbacks count Unicode code points so text limits never split a surrogate pair.

## [0.1.0] - 2026-11-20

First public release. One owner, one peace lily, one ESP32 sensor, one Raspberry Pi 3B gateway and a hosted
Supabase project.

### Gateway (Raspberry Pi)

- `olvar-gateway` Python 3.13 service: subscribes to `olvar/v1/<device_id>/telemetry` and `/status` on the local
  Mosquitto, validates every message against the telemetry v1 contract
  ([contracts/telemetry.v1.schema.json](contracts/telemetry.v1.schema.json)) and drops invalid ones with a
  rate-limited log line. Out-of-range sensor values are stored as null.
- Durable SQLite outbox: every valid reading is committed before upload, deduplicated on
  `(device_id, boot_id, seq)`, and survives restarts and Supabase outages (up to 100,000 rows).
- Clock handling: readings that arrive before NTP sync are held and backfilled from the monotonic clock once it
  syncs.
- Uploader to Supabase PostgREST with the secret key: idempotent batches, exponential backoff, and bisection that
  dead-letters only the rows the database rejects.
- Device rows: firmware version, last seen, online/offline status (MQTT last will) and the climate sensor in use.
- Heartbeat to `gateways` every 5 minutes with the gateway version and queue depth.
- `python -m olvar_gateway status` and `--check-config`; JSON log lines for journald.
- Optional telemetry field `climate_sensor` (`sht31` or `dht11`), stored as `devices.climate_sensor`. A message
  without it sets the column to null; unknown values count as absent and never reject a message.

### Deployment

- `deploy/install.sh` for Raspberry Pi OS Lite 64-bit (Trixie): Mosquitto with per-device users and an ACL,
  nftables rule for MQTT from the LAN only, a sandboxed systemd unit, a journald cap, and pinned, hashed
  dependencies.
- `deploy/update.sh <tag>` moves the Pi to a release tag and re-runs the installer.
- `tools/setup_plant.py` creates the plant and the device and gives the gateway to the owner.
- Step-by-step [docs/DEPLOY.md](docs/DEPLOY.md) and [docs/RUNBOOK.md](docs/RUNBOOK.md).

### Supabase

- Schema with explicit grants and owner-only RLS: plant profiles (Spathiphyllum with sourced care thresholds),
  plants, devices with soil calibration, readings, gateways and chat messages.
- `soil_pct` computed at read time from the device calibration, so a recalibration re-expresses all history.
- Hourly and daily rollups and 90-day raw retention via pg_cron.
- `plant_status_v`: the status pill, per-metric labels and a one-line summary from deterministic threshold rules.
- `device_offline_periods()` for the dashboard Timeline.
- `chat` Edge Function: the plant answers in first person with Claude Sonnet 5.5 (`claude-sonnet-5-5`, switchable
  with `ANTHROPIC_MODEL`) from its live status and history, with an atomic per-plant rate limit.
- Generated TypeScript types in `supabase/types/database.types.ts` for the dashboard.

### Development

- Fake ESP32 publisher, a Mosquitto compose file and end-to-end tests against the local Supabase stack.
- CI: ruff, pytest, pgTAP, generated-types check, Deno tests for the chat function and shellcheck.

[Unreleased]: https://github.com/olvar-gh/olvar-gateway/compare/v0.2.0...HEAD
[0.2.0]: https://github.com/olvar-gh/olvar-gateway/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/olvar-gh/olvar-gateway/releases/tag/v0.1.0
