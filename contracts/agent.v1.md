# Olvar agent contract v1 (Agent space 1.0)

This file is the single source of truth shared by olvar-gateway (Supabase schema, Edge Functions) and
olvar-dashboard (Expo app, web and iOS). The generated `supabase/types/database.types.ts` is its machine-readable
companion; the dashboard pins a copy with `scripts/sync-types.sh`. When this file and the types disagree, the
migrations win and this file is fixed.

| Part | Owner | Status |
|---|---|---|
| (a) Tables, RLS, client RPCs, care-log RPCs | `supabase/migrations/20261214000100_agent_core.sql` | implemented, tested in `supabase/tests/agent_core_test.sql` |
| (b) Mood and care SQL | `supabase/migrations/20261214000200_agent_mood_care.sql` | specified here |
| (c) Edge Functions `chat`, `care-log`, `agent-tick` | `supabase/functions/` | specified here |
| (d) Push delivery | `supabase/functions/_shared/push/`, `agent-tick/notify.ts` | specified here |

Apply the Agent space migrations in this order. The last five migrations define the care day rules in section 6.2.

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

Contents: 1 Conventions. 2 Tables. 3 Message kinds, payloads and triggers. 4 Client RPCs and views. 5 Mood.
6 Care overview and streak. 7 Edge Functions. 8 Proactive engine (agent-tick). 9 Push. 10 Secrets and config.
11 Dashboard rules. 12 Compatibility.

---

## 1. Conventions

- **Times** are `timestamptz` and travel as ISO 8601 strings with an offset (`"2026-12-08T09:05:00+00:00"`).
  Local times and dates are always in `plants.timezone` (IANA). `time` values (quiet hours) are local wall-clock
  times, `"HH:MM:SS"` on the wire, whole minutes only.
- **Ids**: `plants.id` is a uuid; every other new table uses `bigint` identity ids (JSON numbers).
- **Text** shown to the owner is English, in the plant's first person where the plant speaks, and never contains
  an em dash (U+2014). Use a comma, a colon or a full stop. Server code applies `stripEmDashes` to every model
  output before storing it.
- **The plant's name** is `plants.nickname` (for example "Sparks"). Push titles and texts use it.
- **Database errors** (PostgREST `code`): `P0002` not found or not owned, `22023` invalid parameter (the message
  names the field, for example `invalid_kinds`), `P0429` rate limited (`details` = seconds), `42501` privilege,
  `23505` unique violation, `23514` check violation.
- **Edge Function errors** are JSON `{"error": "<code>", ...extra}` with the HTTP status listed per function; every
  function answers CORS preflight like `chat` does (`Access-Control-Allow-Origin: *`, headers `authorization,
  x-client-info, apikey, content-type`, methods `POST, OPTIONS`).

## 2. Tables (part (a), implemented)

All tables have RLS enabled. "Owner" means `plants.owner_id = auth.uid()` for the row's `plant_id`.

### 2.1 `chat_messages` (extended)

| Column | Type | Rule |
|---|---|---|
| `id` | bigint identity | order of the conversation; the dashboard sorts and pages by `id` |
| `plant_id` | uuid | references `plants`, cascade |
| `role` | text | `user`, `plant` or `event` |
| `kind` | text | `text` (default), `care_prompt`, `care_logged`, `event` |
| `payload` | jsonb | object, default `{}`; shape per kind (section 3) |
| `trigger` | text, null | plant rows only: `reply`, `welcome`, `check_in`, `mood_change`, `care_thanks`, `reminder`, `summary`, `insight` |
| `dedupe_key` | text, null | proactive plant rows; unique per plant (section 3.4); 1 to 120 chars |
| `content` | text | 1 to 2000 chars; the plain-text form of the message, always readable on its own |
| `created_at` | timestamptz | default `now()` |
| `based_on_reading_at` | timestamptz, null | plant rows: `recorded_at` of the latest reading the text used |
| `reply_to` | bigint, null, unique | plant rows with trigger `reply`: the user row answered |
| `model`, `tokens_in`, `tokens_out` | | set when Claude wrote the text |
| `error` | text, null | set when the text is the deterministic fallback |

Row shapes (check constraints):

| role | allowed kinds | trigger | reply_to |
|---|---|---|---|
| `user` | `text`, `care_logged` | null | null |
| `plant` | `text`, `care_prompt` | required | required exactly when trigger = `reply` |
| `event` | `event` | null | null |

A BEFORE INSERT trigger sets `trigger = 'reply'` on a plant row that has `reply_to` and no trigger, so the v0.1.0
`chat` function keeps working unchanged until the new one is deployed. Backfill: every existing row became
`kind = 'text'`, `payload = {}`; every existing plant row `trigger = 'reply'`.

Writes: service_role only (Edge Functions). Reads: owner (`chat_read` policy, unchanged). Realtime: INSERT
(unchanged). Indexes: `(plant_id, created_at desc)`, `(plant_id, id desc)`, `(plant_id, trigger, created_at desc)`
where trigger is not null, unique `(plant_id, dedupe_key)` where dedupe_key is not null.

`chat_admit` (the chat quota) now counts only typed user messages (`role = 'user' and kind = 'text'`), so
`care_logged` cards never use the quota. The limits are unchanged: 10 per 5 minutes and 200 per rolling 24 hours
per plant, `P0429` with `details` = retry_after seconds.

### 2.2 `care_events`

| Column | Type | Rule |
|---|---|---|
| `id` | bigint identity | |
| `plant_id` | uuid | references `plants`, cascade |
| `kind` | text | `watered`, `misted`, `fertilised`, `repotted`, `moved` |
| `note` | text, null | 1 to 200 chars |
| `occurred_at` | timestamptz | when the care happened (may be up to 7 days back, never in the future) |
| `source` | text | `chat` (answer to a care card), `quick_action` (Log care sheet or popover), `notification` (push action) |
| `source_message_id` | bigint, null | the `care_prompt` message answered; set null if that message is deleted |
| `created_at` | timestamptz | default `now()` |

One row per kind: logging "watered and moved" writes two rows with the same `occurred_at`. Canonical kind order
everywhere (labels, arrays): watered, misted, fertilised, repotted, moved. Writes: service_role only, through
`care_log_apply` (section 4.6). Reads: owner. Realtime: INSERT. Indexes: `(plant_id, occurred_at desc)`,
`(plant_id, kind, occurred_at desc)`.

### 2.3 `agent_settings` (one row per plant)

| Column | Type | Default | Meaning |
|---|---|---|---|
| `plant_id` | uuid, primary key | | references `plants`, cascade |
| `check_in_mode` | text | `morning_evening` | `changes_only` (no scheduled check-ins), `morning_evening` (07:30 and 21:00), `three_daily` (07:30, 12:30, 21:00) |
| `quiet_start` | time | `22:00` | local; quiet hours run from `quiet_start` to `quiet_end` and may cross midnight |
| `quiet_end` | time | `07:00` | `quiet_start = quiet_end` means no quiet hours; both are below `24:00` (`23514` otherwise) |
| `notify_care` | boolean | true | push for needs (mood_change, reminder) |
| `notify_morning` | boolean | true | push for check-ins, the morning summary and the welcome |
| `notify_weekly_insight` | boolean | true | push for the weekly insight |
| `show_on_lock_screen` | boolean | true | APNs `interruption-level`: `active` when true, `passive` when false |
| `updated_at` | timestamptz | `now()` | refreshed by trigger on every update |

A row exists for every plant: created by the migration for existing plants and by the AFTER INSERT trigger
`plants_create_agent_settings` for new ones. Clients never insert or delete. The owner may update every column
except `plant_id` and `updated_at`. "Inside quiet hours" at local time `t`: `quiet_start < quiet_end` and
`quiet_start <= t < quiet_end`, or `quiet_start > quiet_end` and (`t >= quiet_start` or `t < quiet_end`).

### 2.4 `reminders`

| Column | Type | Rule |
|---|---|---|
| `id` | bigint identity | |
| `plant_id` | uuid | references `plants`, cascade |
| `kind` | text | a care kind (section 2.2); `watered` for the thirsty card |
| `due_at` | timestamptz | within 48 hours of creation |
| `source_message_id` | bigint, null | the `care_prompt` card whose "Remind me" action created it |
| `created_at` | timestamptz | |
| `sent_at` | timestamptz, null | set by agent-tick when the reminder message is written |
| `sent_message_id` | bigint, null | that message |
| `cancelled_at` | timestamptz, null | set when replaced or when care of that kind is logged |

Pending = `sent_at is null and cancelled_at is null`; at most one pending reminder per plant and kind (unique
partial index). A row is never both sent and cancelled. Writes: service_role only (`reminder_set`, agent-tick).
Reads: owner.

### 2.5 `insights`

| Column | Type | Rule |
|---|---|---|
| `id` | bigint identity | |
| `plant_id` | uuid | references `plants`, cascade |
| `kind` | text | `soil_drying`, `light`, `temperature`, `humidity`, `care_rhythm`, `general` |
| `title` | text | 1 to 80 chars, for example "I dry faster on bright days" |
| `body` | text | 1 to 600 chars |
| `period_start`, `period_end` | date | local dates, inclusive; the Monday and Sunday of the week |
| `message_id` | bigint, null | the plant message that announced it |
| `created_at` | timestamptz | |
| `read_at` | timestamptz, null | set once by `mark_insight_read` |

Unique `(plant_id, period_start)`: one insight per week. Writes: service_role only; `read_at` by the owner only
through `mark_insight_read`. Reads: owner. Realtime: INSERT and UPDATE.

### 2.6 `push_subscriptions` (per owner, not per plant)

| Column | Type | Rule |
|---|---|---|
| `id` | bigint identity | |
| `owner_id` | uuid | references `auth.users`, cascade; defaults to `auth.uid()` |
| `platform` | text | `ios` or `web` |
| `token` | text, unique | `ios`: APNs device token, lowercase hex, 64 to 200 chars. `web`: the push endpoint URL (`https://...`) |
| `keys` | jsonb | `ios`: `{}`. `web`: `{"p256dh": "<base64url>", "auth": "<base64url>"}` from `PushSubscription.toJSON().keys` |
| `created_at` | timestamptz | |
| `last_seen_at` | timestamptz | refreshed on register and on every successful delivery |
| `disabled_at` | timestamptz, null | set by the sender on APNs `BadDeviceToken`/`Unregistered` (410) or Web Push 404/410 |

Owner may select, insert (`platform`, `token`, `keys`), update (`keys`, `last_seen_at`, `disabled_at`) and delete
their own rows; the app should use `register_push` / `unregister_push` (section 4.4), which also handle a token that
moves between accounts. Senders use rows with `disabled_at is null`.

### 2.7 `plants.chat_last_read_id`

`bigint`, null, no foreign key. The highest `chat_messages.id` the owner has read; moves forward only, through
`mark_chat_read`. The migration set it to the latest message of every plant, so v0.1.0 history is not shown as
unread.

### 2.8 Server-only tables

- `agent_state (plant_id pk, last_mood, last_mood_since, held_needs text[], last_tick_at, updated_at)`: agent-tick's
  memory per plant. `last_mood` uses the mood keys of section 5; `held_needs` lists moods that arose during quiet
  hours, for the summary when quiet hours end. No client grants.
- `care_log_requests (plant_id, idempotency_key, event_ids bigint[], message_ids bigint[], created_at)`, primary key
  `(plant_id, idempotency_key)`: care-log idempotency, purged after 7 days by the pg_cron job
  `olvar-care-log-requests-purge` (03:40 UTC daily). No client grants.
- `agent_private.reminder_requests (plant_id, idempotency_key, reminder_id)` maps each plant and key to the
  original reminder. The daily `olvar-reminder-requests-purge` job (03:40 UTC) deletes keys for reminders
  created more than seven days ago. Reminder history stays intact. Clients have no access to the keys.

### 2.9 Access summary

| Object | anon | authenticated (owner rows only) | service_role |
|---|---|---|---|
| `chat_messages` | none | select | select, insert |
| `care_events`, `reminders` | none | select | all |
| `insights` | none | select; `read_at` via `mark_insight_read` | all |
| `agent_settings` | none | select; update of the settings columns | all |
| `push_subscriptions` | none | select, insert, update, delete own rows | all |
| `agent_state`, `care_log_requests` | none | none | all |
| `chat_unread_v` | none | select | select |
| `mark_chat_read`, `mark_insight_read`, `register_push`, `unregister_push`, `care_event_label` | none | execute | execute |
| `care_log_apply`, `reminder_set`, `chat_admit`, `agent_quiet_at` | none | none | execute |

Realtime publication `supabase_realtime`: `readings`, `devices`, `chat_messages` (v0.1.0) plus `care_events` and
`insights`.

## 3. Message kinds, payloads and triggers

### 3.1 Kinds

| kind | role | What the dashboard renders | `content` |
|---|---|---|---|
| `text` | user or plant | a bubble | the message |
| `care_prompt` | plant | a bubble with `content`, then a care card from `payload` | the plant's sentence, for example "I'm a little thirsty. My soil is drying out." |
| `care_logged` | user | a user-side "Logged" card, for example "Logged, Watered" | `"Logged: watered, moved"` |
| `event` | event | a centred system row, for example "Watered, 18:05" | the label |

The dashboard parses `payload` per kind with a schema; an unknown kind or a payload that does not parse is shown
as a plain bubble of `content` (by role, `event` as a system row).

### 3.2 Payloads

Common optional keys on plant `text` and `care_prompt` rows:

- `suggestions`: 0 to 2 quick replies, `[{"label": string <= 28 chars, "action": "send" | "open_care" |
  "open_mood" | "open_log_care"}]`. `send` sends `label` as a user message; the `open_*` actions open the Care
  panel, the Mood panel or the Log care sheet/popover. Chips come from the latest plant message only.
- `mood`: the mood key (section 5) when the message was written.
- `insight_id` (trigger `insight`), `reminder_id` (trigger `reminder`), `care_event_ids` (trigger `care_thanks`).
- `held_needs` (trigger `summary`): mood keys that were held back during quiet hours.

`care_prompt` (required keys `care_kind`, `title`, `body`, `actions`):
```json
{
  "care_kind": "watered",
  "title": "Water me today?",
  "body": "About one glass is enough. My soil is at 28%.",
  "actions": [
    {"id": "log_care", "label": "I watered you"},
    {"id": "remind", "label": "Remind me at 18:00", "remind_at": "2026-12-08T09:00:00+00:00"}
  ],
  "mood": "thirsty",
  "suggestions": [{"label": "When do I need water?", "action": "send"}]
}
```
`care_kind` is the care kind the card asks for (thirsty: `watered`; too dry air: `misted`; too dark, too cold or too
warm: `moved`). `log_care` logs `care_kind` through care-log mode 1 with `source_message_id` = the card's id.
`remind` creates a reminder through care-log mode 2 with that `remind_at` (always present on a `remind` action, a
whole minute within the next 48 hours, shown as local `HH:MM` in its label). A card without a sensible reminder time
omits the `remind` action. Card state is derived, never stored on the card: **logged** when a `care_logged` message
with `payload.source_message_id` = card id exists (or a `care_events` row with that `source_message_id`);
**reminder set** when a pending `reminders` row has that `source_message_id`; otherwise **open**.

`care_logged` (required keys `kinds`, `occurred_at`, `event_ids`):
```json
{"kinds": ["watered"], "occurred_at": "2026-12-08T09:05:00+00:00", "event_ids": [41], "source_message_id": 118}
```

`event` (required keys `label`, `kinds`, `occurred_at`):
```json
{"label": "Watered and moved, 18:05", "kinds": ["watered", "moved"], "occurred_at": "2026-12-08T09:05:00+00:00",
 "event_ids": [41, 42]}
```
Label format (`care_event_label`): kinds in canonical order, the first capitalised, joined as "A", "A and b" or
"A, b and c", then `", HH:MM"` in the plant's local time (24-hour).

### 3.3 Triggers (plant rows)

| trigger | Written by | reply_to | Typical kind | Pushed (setting) |
|---|---|---|---|---|
| `reply` | chat | the user row | text | never |
| `care_thanks` | care-log | null | text | never |
| `welcome` | agent-tick | null | text | `notify_morning` |
| `check_in` | agent-tick | null | text | `notify_morning` |
| `mood_change` | agent-tick | null | care_prompt when entering thirsty, else text | `notify_care` |
| `reminder` | agent-tick | null | care_prompt (only the `log_care` action) | `notify_care` |
| `summary` | agent-tick | null | text, or care_prompt when a held need still needs care | `notify_morning` |
| `insight` | agent-tick | null | text | `notify_weekly_insight` |

### 3.4 `dedupe_key` formats (agent-tick)

Every proactive row carries a key; inserting with `on conflict (plant_id, dedupe_key) where dedupe_key is not null
do nothing` makes re-runs and overlapping ticks harmless. `<date>` is the local date `YYYY-MM-DD`.

| trigger | key | Period |
|---|---|---|
| `welcome` | `welcome` | once per plant |
| `check_in` | `check_in:<date>:<slot>`, slot `morning` (07:30), `midday` (12:30), `evening` (21:00) | one per slot per day |
| `mood_change` | `mood_change:<mood>:<date>:<am or pm>` (half of the local day in which the mood began) | one per mood per half day |
| `reminder` | `reminder:<reminders.id>` | once per reminder |
| `summary` | `summary:<date>` | one per day |
| `insight` | `insight:<period_start>` | one per week |

`reply` and `care_thanks` rows have no key.

## 4. Client RPCs and views (part (a), implemented)

### 4.1 `mark_chat_read(p_plant_id uuid, p_message_id bigint) returns bigint`
Moves `plants.chat_last_read_id` to `p_message_id` if that is further; returns the marker after the call (never
smaller than before). Errors: `P0002 plant_not_found` (not the caller's plant), `22023 message_not_found` (message
not in that plant). The app calls it with the id of the latest visible message once the list is at the bottom.
```json
POST /rest/v1/rpc/mark_chat_read  {"p_plant_id": "00000000-0000-4000-8000-0000000000b1", "p_message_id": 6}
-> 6
```

### 4.2 `chat_unread_v` (security invoker)
One row per plant the caller owns: `plant_id`, `last_read_id`, `unread_count` (plant messages with `id >
last_read_id`), `first_unread_id` (where the "N new messages" divider goes, null when none). Own user rows and
event rows never count as unread.
```json
{"plant_id": "00000000-0000-4000-8000-0000000000b1", "last_read_id": 5, "unread_count": 1, "first_unread_id": 6}
```

### 4.3 `mark_insight_read(p_insight_id bigint) returns insights`
Sets `read_at` once (keeps the first time) and returns the row. `P0002 insight_not_found` otherwise.

### 4.4 `register_push(p_platform text, p_token text, p_keys jsonb default '{}') returns push_subscriptions` and `unregister_push(p_token text) returns boolean`
`register_push` upserts by token for the caller: a token known for another account moves to the caller, a disabled
one is re-enabled, `last_seen_at` is refreshed; iOS tokens are lowercased. `22023 invalid_subscription` when the
shape rules of 2.6 fail; `42501 not_signed_in` without a session. Call it on permission grant, on every app start
while permission is granted, and on token refresh. `unregister_push` deletes the caller's row for that token (call
it on sign out); returns false when there was none.
```json
POST /rest/v1/rpc/register_push
{"p_platform": "web", "p_token": "https://fcm.googleapis.com/fcm/send/abc...",
 "p_keys": {"p256dh": "BOr...", "auth": "k2..."}}
POST /rest/v1/rpc/register_push  {"p_platform": "ios", "p_token": "a1b2...64 hex..."}
```

### 4.5 `care_event_label(p_kinds text[], p_at timestamptz, p_timezone text) returns text`
The label of 3.2, for example `care_event_label('{watered,moved}', '2026-12-08 09:05Z', 'Asia/Seoul')` =
`"Watered and moved, 18:05"`.

### 4.6 `care_log_apply(...) returns jsonb` (service_role only, used by care-log)
```
care_log_apply(p_owner_id uuid, p_plant_id uuid, p_kinds text[], p_occurred_at timestamptz default null,
               p_note text default null, p_source text default null, p_source_message_id bigint default null,
               p_idempotency_key text default null)
```
One transaction under the plant row lock:
1. ownership (`P0002 plant_not_found`);
2. if `p_idempotency_key` was seen for this plant: return the recorded rows with `"replayed": true` and write
   nothing;
3. validate (`22023` with message `invalid_kinds`: 1 to 5 distinct known kinds; `invalid_occurred_at`: not more than
   1 minute in the future, not more than 7 days back, default now, clamped to now; `invalid_note`: 1 to 200 chars;
   `invalid_source`; `invalid_source_message`: must be a `care_prompt` of this plant; `invalid_idempotency_key`:
   8 to 64 chars). `source` defaults to `chat` with a source message, else `quick_action`;
4. insert one `care_events` row per kind (canonical order), one `event` chat row, and, when
   `p_source_message_id` is given, one user `care_logged` row;
5. cancel the plant's pending reminders of the logged kinds;
6. record the key with the event and message ids.

Returns `{"replayed": false, "events": [care_events rows], "messages": [chat_messages rows in id order]}`. The
caller then inserts the plant's `care_thanks` message and appends its id:
`update care_log_requests set message_ids = message_ids || <id> where plant_id = $1 and idempotency_key = $2`.

### 4.7 `reminder_set(p_owner_id uuid, p_plant_id uuid, p_due_at timestamptz, p_source_message_id bigint, p_kind text default null, p_idempotency_key text default null) returns reminders` (service_role only)
Kind defaults to the source card's `care_kind`, else `watered`. Each new action replaces the plant's pending
reminder of that kind. The RPC checks ownership and locks the plant row just as `care_log_apply` does. A retry
with the same plant and key returns the original row in its current state, even after its due time, while the
key is retained (at least seven days). Replaying a stored key never reactivates a cancelled or sent reminder
or replaces a newer one. A missing or expired key starts a new action.

Errors include `P0002 plant_not_found` and `22023` for `invalid_idempotency_key` (outside 8 to 64 characters),
`invalid_remind_at` (new reminder due in the past, now or more than 48 hours ahead), `invalid_source_message`
and `invalid_kind`.

## 5. Mood (part (b), migration 20261214000200)

### 5.1 `plant_mood_v` (security invoker, one row per plant the caller can see)

| Column | Type | Meaning |
|---|---|---|
| `plant_id` | uuid | |
| `mood` | text | `thriving`, `thirsty`, `needs_light`, `too_cold`, `too_warm`, `resting`, `uneasy`, `offline`, `no_data` |
| `headline` | text | first person, short (fixed per mood, table below) |
| `detail` | text | first person, one line built from the readings |
| `metric` | text, null | for `uneasy`, `thirsty`, `needs_light`, `too_cold`, `too_warm`: the metric key (`soil`, `light`, `temperature`, `humidity`) that decided it |
| `since` | timestamptz, null | when the current mood began (from readings and offline periods); null for `no_data` |
| `based_on_reading_at` | timestamptz, null | `plant_status_v.latest_reading_at` |
| `in_quiet_hours` | boolean | local now is inside the plant's quiet hours |
| `computed_at` | timestamptz | `now()` |

It is derived from `plant_status_v`, `devices` and `agent_settings`. The view may be built on a function with an
explicit clock (for example `plant_mood_at(p_plant_id, p_now)`) so tests can fix the time; the view is the contract.

### 5.2 Priority (first match wins)

| # | mood | Condition (from `plant_status_v`) |
|---|---|---|
| 1 | `no_data` | `overall = 'no_data'` (no device, or no reading ever) |
| 2 | `offline` | `overall = 'offline'` (no reading for more than 180 s, or the device reported offline) |
| 3 | `thirsty` | `soil_status` in (`low`, `critical_low`) |
| 4 | `too_cold` | `temperature_status` in (`low`, `critical_low`) |
| 5 | `too_warm` | `temperature_status` in (`high`, `critical_high`) |
| 6 | `needs_light` | `light_status` in (`low`, `critical_low`) |
| 7 | `uneasy` | any other metric status that is not `ok` or `unknown` (soil too wet, air too dry or too humid, too bright) |
| 8 | `resting` | inside quiet hours, every metric `ok` or `unknown` |
| 9 | `thriving` | otherwise |

The dashboard never re-derives this. "Needs care" moods (streak, week strip) are `thirsty`, `too_cold`, `too_warm`
and `needs_light`.

### 5.3 Texts (written by the server, never by the dashboard)

| mood | headline | detail example |
|---|---|---|
| `thriving` | Feeling great | Moist soil, bright light, cozy air |
| `thirsty` | A little thirsty | Soil is drying out, light and air are fine |
| `needs_light` | Needs more light | It has been dim for most of the day |
| `too_cold` | A bit too cold | It is 15°C here, I like 18 to 27°C |
| `too_warm` | A bit too warm | It is 31°C here, I like 18 to 27°C |
| `resting` | Resting | Quiet hours, everything is fine |
| `uneasy` | Not quite right | the metric's label from `plant_status_v`, for example "Air a bit dry" |
| `offline` | Can't feel my sensor | No readings since 18:05 |
| `no_data` | Waiting for my sensor | I have not had a reading yet |

Example row:
```json
{"plant_id": "00000000-0000-4000-8000-0000000000b1", "mood": "thirsty", "headline": "A little thirsty",
 "detail": "Soil is drying out, light and air are fine", "metric": "soil",
 "since": "2026-12-08T06:12:00+00:00", "based_on_reading_at": "2026-12-08T09:04:00+00:00",
 "in_quiet_hours": false, "computed_at": "2026-12-08T09:05:00+00:00"}
```

Example after a gap in Seoul, with the last reading at 21:56 local time and the first missed minute at 21:57.
```json
{"plant_id": "d1431074-56e3-4d78-86bc-0e979d9f3670", "mood": "offline", "headline": "Can't feel my sensor",
 "detail": "No readings since 21:56", "metric": null, "since": "2026-12-08T12:57:00+00:00",
 "based_on_reading_at": "2026-12-08T12:56:00+00:00", "in_quiet_hours": true,
 "computed_at": "2026-12-08T13:00:00+00:00"}
```

Dashboard colour per mood (dot and Mood widget; text always comes from the view): thriving `status/good`, thirsty
`data/water`, needs_light `data/light`, too_cold `data/humidity`, too_warm `data/temp`, resting `brand/olive`,
uneasy `status/warn`, offline and no_data `text/tertiary`.

## 6. Care overview and streak (part (b))

### 6.1 `care_overview(p_plant_id uuid) returns jsonb` (stable, security invoker)
Null-safe without readings or device. `P0002` when the caller cannot see the plant.
```json
{
  "plant_id": "00000000-0000-4000-8000-0000000000b1",
  "timezone": "Asia/Seoul",
  "today": "2026-12-08",
  "streak_days": 13,
  "streak_since": "2026-11-26",
  "week": [
    {"date": "2026-12-02", "care_kinds": ["watered"], "needs_care": false, "streak_ok": true, "is_today": false},
    {"date": "2026-12-08", "care_kinds": [], "needs_care": true, "streak_ok": true, "is_today": true}
  ],
  "last_event": {"id": 41, "kind": "watered", "occurred_at": "2026-12-07T09:05:00+00:00", "note": null,
                 "source": "chat"},
  "next_water_at": "2026-12-10T00:00:00+00:00",
  "next_water_hint": "In about 2 days",
  "upcoming": [
    {"kind": "watered", "title": "Water", "due_at": "2026-12-10T00:00:00+00:00", "hint": "In about 2 days",
     "reason": "soil_drying"},
    {"kind": "misted", "title": "Mist my leaves", "due_at": "2026-12-08T09:05:00+00:00", "hint": "Air is a bit dry",
     "reason": "humidity_low"},
    {"kind": "fertilised", "title": "Fertilise", "due_at": "2026-12-18T09:05:00+00:00", "hint": "Every 4 weeks",
     "reason": "schedule"}
  ],
  "counts_30d": {"watered": 9, "misted": 3, "fertilised": 1, "repotted": 0, "moved": 1},
  "last_by_kind": {"watered": "2026-12-07T09:05:00+00:00", "misted": null, "fertilised": "2026-11-20T03:00:00+00:00",
                   "repotted": null, "moved": "2026-12-02T10:00:00+00:00"}
}
```
- `week`: always 7 entries, the local days ending today, oldest first. `care_kinds`: distinct kinds logged that day
  (canonical order). `needs_care`: the plant spent at least 1 hour that day in a needs-care mood. `streak_ok`: the
  day does not break the streak (6.2).
- `last_event`: the latest care event or null.
- `next_water_at`: estimated from the recent soil drying slope (soil % per hour over the last readings since the
  last watering) as the time soil reaches the `low` threshold; null when soil is uncalibrated, there is no slope, or
  no data. `next_water_hint`: "Today", "Tomorrow", "In about N days", or "Check my soil" when null.
- `upcoming`: sorted by `due_at`; water from `next_water_at` (omitted when null); mist when humidity is `low` or
  `critical_low` now or its 24 h trend is falling below the ok band (due now); fertilise 28 days after the last
  `fertilised` event, or due now with hint "Not logged yet" when there is none. Reasons: `soil_drying`,
  `humidity_low`, `schedule`, `not_logged`.
- `counts_30d`: events per kind with `occurred_at` in the last 30 days (every kind present, zero allowed).

Example forecast fields for the Seoul plant at 22:00. Soil is at 47% and has been drying by one percentage
point per hour since watering. It reaches the 35% threshold at 10:00 tomorrow.
```json
{
  "next_water_at": "2026-12-09T01:00:00+00:00",
  "next_water_hint": "Tomorrow",
  "upcoming": [
    {"kind": "misted", "title": "Mist my leaves", "due_at": "2026-12-08T13:00:00+00:00",
     "hint": "Air is getting drier", "reason": "humidity_low"},
    {"kind": "watered", "title": "Water", "due_at": "2026-12-09T01:00:00+00:00",
     "hint": "Tomorrow", "reason": "soil_drying"},
    {"kind": "fertilised", "title": "Fertilise", "due_at": "2026-12-18T00:00:00+00:00",
     "hint": "Every 4 weeks", "reason": "schedule"}
  ]
}
```

### 6.2 Streak rule
A local day breaks the streak when the plant was **left needing care for 12 hours or more**: for each needs-care
episode (a continuous period in `thirsty`, `too_cold`, `too_warm` or `needs_light`, from the mood history), the
part from 12 hours after its start until it ends is "neglected time"; any local day that overlaps neglected time is
broken. Offline and no-data periods neither break nor extend anything. `streak_days` counts consecutive unbroken
observed days through today. `streak_since` is the first of them. Observation starts on the plant's local
creation date. A later timezone change preserves that first saved date. A broken today gives `streak_days = 0` and
`streak_since = null`. Example: thirsty from Mon 08:00 to Tue 22:00 means neglected Mon 20:00 to Tue 22:00, so
Monday and Tuesday are broken and on Wednesday the streak is 1 since Wednesday.

**A completed plant-local day is final.** Nightly retention saves each completed day once in
`agent_private.care_day_records` before removing expired raw readings. Before a change to either soil calibration
endpoint, timezone, threshold overrides, plant profile, preset thresholds or sensor link, the database first
saves pending completed days using the outgoing device, its readings and the settings in force when those days
ended. This runs on every path and never depends on whether the plant already has saved days: inserting a
device that already names the plant, attaching, detaching or deleting a device, and each settings change.
A change of `owner_id` on the plant or on its linked device is such an input too, because the owner's preview
runs under row level security while saving does not; it saves pending days before visibility changes.
The gateway's upserts never name `owner_id`. Linking a plant's first sensor therefore saves the days before the link as unobserved, and a late reading for
one of those days cannot change it. Preset edits cover every plant using the preset. Unlinking, deleting or
replacing the sensor preserves the old days even if the nightly job has yet to run.

For a linked sensor, the database compares the plant-local dates of `recorded_at` and `received_at`.
When an `ntp` or `backfilled` sample arrives on a later local date, the database saves all pending completed
days before inserting the sample. The raw reading is still stored. Filling a gap after midnight therefore
has the same effect on the completed day's streak and week flags whether retention ran first or runs later.
Updating the sensor, time, clock source or values of a stored reading from an earlier local date, deleting such
a reading, truncating `readings` and changing `plants.created_at` also save pending completed days first. A change
to a reading's `received_at` alone saves nothing. The gateway's routine status upsert never names a plant, so it
takes no care lock and saves nothing.

**A finished day is evaluated as of its own end.** For a plant-local date D that has ended, the evaluation clock is
the end of D (the next local midnight), never the time of the request. Only readings with `recorded_at` before the
end of D count for D, plus the usual lookback before D. The last reading before the end of D follows the 180 second
gap rule against that clock: it holds until the end of D when the end is within 180 seconds, otherwise for one
minute. Readings recorded after the end of D and the moment the question is asked do not change D. The device
status (`status`, `status_changed_at`) is not an input for a finished day: the offline cutoff applies only to
today and to the live mood. `care_overview` (its week strip and streak), nightly retention and every
save-before-change trigger obtain an unsaved finished day from the same function, `agent_private.care_day`, so a
preview and the saved record agree at any moment after the day ended and in any order of preview, retention and
reconnect. Example: cold samples every minute from 11:59:30 to 23:57:30 UTC end 150 seconds before midnight, so
the last one holds until midnight, the run lasts 12 h 00 min 30 s and the day is broken whether it is previewed at
00:00:05, 00:01:05 or 03:30 or saved by retention. If the last sample were 182 seconds before midnight it would
hold one minute, the run would last 11 h 59 min and the day would not be broken. A sensor that went offline at
17:59:30 after cold samples from 06:00 to 17:59:15 gives the same broken day whether it reconnects before or
after retention, because its last sample holds one minute, to 18:00:15.

The private records contain `observed`, `needs_care` and `streak_ok` for each plant and date. Owners can read
their own records through RLS. Duplicate inserts leave the first result intact. Updates, deletes and
truncation are rejected while the plant exists. There is no age-based purge: the only way saved days are removed
is deleting the plant, directly or by deleting the owner account, which cascades to its records.
Late readings and changes to the sensor or settings cannot revise a saved day. Raw reading retention leaves
these records intact. The upgrade to `20261214001200_agent_care_day_backlog_and_owner.sql` saves every finished, unsaved day of every existing
plant through the same sealing path, so `care_overview` only evaluates the days after the latest saved date.

Only dates after the latest saved date are calculated. Finished ones follow the rule above. The unfinished day
is evaluated live with the real clock, the currently linked sensor and current settings for the whole day, and a
need that continues across midnight counts for today. Readings from two devices are never merged. Earlier samples from the
current sensor can establish that a need continued across midnight. If a timezone change makes a saved date
today again, the week and streak use its original result exactly once. The current mood still follows the
current sensor and settings.

### 6.3 Helpers for agent-tick
`agent_due_plants(p_now timestamptz default now())` (service_role only) returns one row per plant that has a
device or no messages yet, with everything the decision function needs:
`plant_id, owner_id, nickname, timezone, local_now (timestamp), mood, mood_since, mood_metric, in_quiet_hours,
check_in_mode, quiet_start, quiet_end, notify_care, notify_morning, notify_weekly_insight, show_on_lock_screen,
last_mood, last_mood_since, held_needs, has_messages, last_by_trigger jsonb ({"check_in": "<ts>", ...}),
due_reminder_ids bigint[], last_care_at timestamptz`. Part (b) may add columns but not remove these.

Example row from `agent_due_plants('2026-12-08T13:00:00Z')` as quiet hours begin in Seoul.
```json
{
  "plant_id": "aaaaaaaa-0000-4000-8000-000000000001", "owner_id": "11111111-1111-4111-8111-111111111111",
  "nickname": "water", "timezone": "Asia/Seoul", "local_now": "2026-12-08T22:00:00",
  "mood": "resting", "mood_since": "2026-12-08T13:00:00+00:00", "mood_metric": null,
  "headline": "Resting", "detail": "Quiet hours, everything is fine", "based_on_reading_at": "2026-12-08T13:00:00+00:00",
  "in_quiet_hours": true, "check_in_mode": "morning_evening", "quiet_start": "22:00:00", "quiet_end": "07:00:00",
  "notify_care": true, "notify_morning": true, "notify_weekly_insight": true, "show_on_lock_screen": true,
  "last_mood": null, "last_mood_since": null, "held_needs": [], "has_messages": false, "last_by_trigger": {},
  "due_reminder_ids": [], "last_care_at": "2026-12-08T09:00:00+00:00"
}
```

## 7. Edge Functions (part (c))

All functions: `POST` only (`405 method_not_allowed`), `OPTIONS` preflight `204`, invalid JSON `400 invalid_json`,
unhandled errors `500 internal`. `chat` and `care-log` require the owner's JWT (`verify_jwt` on; `401
unauthorized`) and check ownership through a user-scoped read of `plants` (`404 plant_not_found`).

### 7.1 `chat` (v0.1.0 request and response kept)
Request: `{"plant_id": uuid, "message": string, 1 to 1000 chars after trim}`.
Response 200: `{"reply": <chat_messages row>}` where the row is a plant `text` message with `trigger = 'reply'`,
`reply_to` = the admitted user row, and `payload.suggestions` with 0 to 2 items (3.2), chosen deterministically from
the mood and the conversation (for example thirsty: `{"label": "When do I need water?", "action": "send"}`; after a
care question: `{"label": "Show my care history", "action": "open_care"}`). Errors (unchanged): `400
invalid_plant_id`, `400 invalid_message` with `max_chars: 1000`, `401 unauthorized`, `404 plant_not_found`, `429
rate_limited` with `retry_after` (seconds, also in the `Retry-After` header).
```json
{"reply": {"id": 120, "plant_id": "00000000-0000-4000-8000-0000000000b1", "role": "plant", "kind": "text",
  "trigger": "reply", "reply_to": 119, "content": "Tomorrow morning would be perfect. My soil is at 41%.",
  "payload": {"mood": "thriving", "suggestions": [{"label": "Show my care history", "action": "open_care"}]},
  "based_on_reading_at": "2026-12-08T09:04:00+00:00", "dedupe_key": null, "model": "claude-sonnet-5-5",
  "tokens_in": 2150, "tokens_out": 48, "error": null, "created_at": "2026-12-08T09:05:03+00:00"}}
```
History for the model: the last 10 completed pairs as before, plus proactive plant messages, `care_logged` rows and
`event` rows from the same window, rendered as short context lines (for example `[event 18:05] Watered`), never as
user turns. The admitted message stays the final user turn.

### 7.2 `care-log`
Mode is chosen by the body: `remind_at` present means mode 2, otherwise mode 1; both `kinds` and `remind_at`
gives `400 invalid_request`.

**Mode 1, log care.** Request:
```json
{"plant_id": "00000000-0000-4000-8000-0000000000b1", "kinds": ["watered", "moved"],
 "occurred_at": "2026-12-08T09:05:00Z", "note": "By the window", "source": "quick_action",
 "source_message_id": null, "idempotency_key": "6f1c2b7e-1d2a-4c55-9d1e-7b1f0c9b2a10"}
```
`kinds` is required (1 to 5 distinct care kinds). `occurred_at` defaults to now and can be up to 7 days back.
The server accepts up to 1 minute of forward clock skew and clamps future times to now.
The optional `note` is trimmed to check its length of 1 to 200 characters. Empty text counts as no note.
The default `source` is `chat` for a card and `quick_action` otherwise. Push actions use `notification`.
An optional `source_message_id` must identify a `care_prompt` for this plant. The app supplies a UUID as the
optional `idempotency_key` (8 to 64 characters) and reuses it on retries.

The function calls `care_log_apply` (4.6). For a new log, it writes a `care_thanks` message and appends its ID
to the request record. Claude uses the plant voice and mentions the streak from `care_overview` and the next
expected watering when known. The function uses deterministic text when Claude is unavailable or the plant has
reached its limit of 20 calls in 24 hours. If care committed and the reply write was interrupted,
a retry looks up the reply by the original event IDs and fills a missing reply with deterministic text.
A unique index on the plant and event IDs allows one thank-you even when requests overlap.

Response 200:
```json
{"replayed": false,
 "events": [{"id": 41, "plant_id": "...", "kind": "watered", "note": "By the window", "source": "quick_action",
             "source_message_id": null, "occurred_at": "2026-12-08T09:05:00+00:00", "created_at": "..."},
            {"id": 42, "kind": "moved", "...": "..."}],
 "messages": [{"id": 121, "role": "event", "kind": "event", "content": "Watered and moved, 18:05", "...": "..."},
              {"id": 122, "role": "plant", "kind": "text", "trigger": "care_thanks",
               "content": "Thank you! That is 14 days in a row. I will need water again in about 3 days.",
               "payload": {"care_event_ids": [41, 42]}, "...": "..."}]}
```
With a card answer `messages` is event, care_logged, care_thanks. A replay returns the rows of the first call
with `"replayed": true`. Errors: `400 invalid_plant_id`, `400 invalid_kinds`, `400 invalid_occurred_at`, `400
invalid_note`, `400 invalid_source`, `400 invalid_source_message`, `400 invalid_idempotency_key`, `401`, `404
plant_not_found`.

**Mode 2, reminder.** Request:
`{"plant_id": "...", "remind_at": "2026-12-08T09:00:00Z", "source_message_id": 118, "idempotency_key": "remind-118-a"}`.
Optional `kind` defaults to the card's `care_kind`. Send a fresh `idempotency_key` (8 to 64 characters) per action
and reuse it for every retry. Calls `reminder_set` (4.7) and returns `{"reminder": <reminders row>}` with HTTP 200.
Errors include `400 invalid_remind_at`, `400 invalid_source_message`, `400 invalid_kind`,
`400 invalid_idempotency_key`, `401` and `404 plant_not_found`.

### 7.3 `agent-tick` (not callable by users)
`verify_jwt = false` in `supabase/config.toml`; the function requires header `x-agent-tick-secret` equal to
`AGENT_TICK_SECRET` (constant-time comparison); missing secret config or a wrong header gives `401 unauthorized`.
Request body: `{}`; optional `{"plant_id": uuid}` to tick one plant; optional `{"now": iso}` only when
`AGENT_TICK_ALLOW_NOW=true` (local testing). Response 200:
```json
{"now": "2026-12-08T09:05:00+00:00", "plants": 1,
 "sent": [{"plant_id": "...", "message_id": 130, "trigger": "check_in", "pushed": 1}],
 "skipped": [{"plant_id": "...", "trigger": "check_in", "reason": "quiet_hours"}],
 "errors": []}
```
A failure for one plant is reported in `errors` (`{"plant_id", "error"}`) and does not stop the others.

## 8. Proactive engine (agent-tick, every 5 minutes)

Inputs per plant come from `agent_due_plants(now)`; the decision is a pure function. Rules:

1. **Quiet hours** use PostgreSQL's `local_now` and `in_quiet_hours`. No proactive message or push goes out
   during quiet hours. A new need goes into `agent_state.held_needs` for the summary. When a tick crosses into
   another minute, the service checks `agent_quiet_at(p_plant_id uuid, p_now timestamptz)` before generation
   and again before writing, using the tick instant plus elapsed time. After the push subscription lookup,
   `agent_quiet_at` checks the current settings even within the same minute, immediately before the delivery
   batch for that message starts. If quiet hours have begun, the message stays stored, no push is sent, and
   the need is held for the morning summary just as it would be at decision time (`sent[].held_for_quiet` is
   `true`, `pushed` is 0). That evaluation is the last one.
   A request already handed to APNs or Web Push is not recalled, and a push whose delivery batch started before
   `quiet_start` is conformant even if the network call completes after it.
2. **welcome**: once, when the plant has no messages at all (first tick outside quiet hours).
3. **mood_change**: when `mood` differs from `agent_state.last_mood` and the new mood is `thirsty`, `too_cold`,
   `too_warm`, `needs_light`, `uneasy` or `offline` (offline only once it has lasted 30 minutes). Thirsty writes a
   `care_prompt` (`care_kind` watered, title "Water me today?", body about one glass, actions `log_care` and
   `remind` with `remind_at` = the next of 18:00 or 12:00 local that is at least 1 hour ahead and outside quiet
   hours, within 48 hours). A return to `thriving` from a needs-care mood after a care event since the need began
   writes a short recovery `text` (trigger `mood_change`, `payload.mood` = `thriving`). Other transitions only update
   `agent_state`.
4. **check_in**: slots 07:30 (`morning`), 12:30 (`midday`), 21:00 (`evening`) local; `morning_evening` uses morning
   and evening, `three_daily` all three, `changes_only` none. Due from the slot time for 2 hours, skipped when the
   slot is inside quiet hours, and the morning slot is skipped when a summary was written today.
5. **reminder**: each pending reminder with `due_at <= now` (held until quiet hours end) becomes a `care_prompt`
   with only the `log_care` action and `payload.reminder_id`; the reminder gets `sent_at` and `sent_message_id`.
   The insert and update commit together. A concurrent cancellation that wins the update returns a
   `not_pending` skip with no card or push.
6. **summary**: at the first tick at or after `quiet_end` (within 2 hours) when `held_needs` is not empty: one
   message about needs during quiet hours and what is still needed (a `care_prompt` when a held need is still
   current), then `held_needs` is cleared. The summary includes changes that `mood_since` places between
   the last quiet tick and `quiet_end`. Those changes produce no separate `mood_change` message. A change that
   becomes eligible only after today's summary was written (for example an outage since 06:58 that settles at
   07:30 after a 07:00 summary) was not covered by it and produces one `mood_change` message as in rule 3.
7. **insight**: Sunday, first tick from 19:00 local (within 3 hours, outside quiet hours), when the week has at
   least 3 days of readings: compute one finding deterministically from the week's readings and care events, insert
   `insights` (period Monday to that Sunday) and announce it with `payload.insight_id`; `insights.message_id` is
   set in the same transaction as the announcement. If the announcement fails, the next eligible tick
   reuses the saved insight.
8. **At most one message per trigger per period** (3.4). Each tick claims a per-plant lease with
   `agent_tick_claim`. The unique `dedupe_key` index prevents duplicates even if the lease expires.
9. **Text**: every message text comes from Claude with the plant voice and the context (mood headline and detail,
   recent care, upcoming care, latest readings), then `stripEmDashes`; on any failure or without
   `ANTHROPIC_API_KEY` the deterministic fallback for that trigger and mood is stored with `error` set.
10. After each insert, `notify(message)` (section 9) runs; it never throws into the tick.

The schedule: pg_cron job `olvar-agent-tick`, `*/5 * * * *`, calls the function with pg_net, reading the URL and the
secret from Supabase Vault entries `olvar_agent_tick_url` (for example
`https://<project-ref>.supabase.co/functions/v1/agent-tick`) and `olvar_agent_tick_secret`. When either entry is
missing the job does nothing and does not fail.

## 9. Push (part (d))

Generic payload (the same object is the Web Push message body and the custom data of the APNs payload):
```json
{"title": "Sparks", "body": "I'm a little thirsty. Water me today?", "plant_id": "00000000-0000-4000-8000-0000000000b1",
 "message_id": 130, "category": "CARE_PROMPT_REMIND", "trigger": "mood_change", "care_kind": "watered",
 "remind_at": "2026-12-08T09:00:00+00:00"}
```
- `title`: `plants.nickname`. `body`: the message `content`, truncated to 178 characters (ending with "..." when cut).
- `category`: `CARE_PROMPT_REMIND` for `care_prompt` messages whose card has a `remind` action with `remind_at`,
  `CARE_PROMPT` for any other `care_prompt` message, `MESSAGE` otherwise. `care_kind` is present for both care prompt
  categories; `remind_at` (from the `remind` action) only for `CARE_PROMPT_REMIND`. The same value is the APNs
  `aps.category` and the Web Push payload `category`.
- Recipients: the plant owner's `push_subscriptions` with `disabled_at is null`, when the trigger's setting (3.3)
  is true. `reply` and `care_thanks` are never pushed.

APNs (HTTP/2, token auth, ES256 JWT with `APNS_KEY_ID` and `APNS_TEAM_ID`, refreshed at most every 50 minutes):
host `api.sandbox.push.apple.com` when `APNS_ENV=sandbox`, else `api.push.apple.com`; headers
`apns-topic: APNS_TOPIC` (default `app.olvar.dashboard`), `apns-push-type: alert`, `apns-priority: 10`.
APNs keeps every top-level field of the generic payload, including `category`, and adds an `aps` object.
`aps.alert` repeats `title` and `body`, `aps.category` matches `category`, `aps.sound` is `default`, and
`aps.thread-id` is `plant_id`. The `aps.interruption-level` is `active` when `show_on_lock_screen` is true and
`passive` otherwise.

iOS notification categories and actions (titles are fixed per category): `CARE_PROMPT_REMIND` has `LOG_CARE`
("Log it"), `REMIND` ("Remind me later") and `OPEN` ("Open chat"). `CARE_PROMPT` has `LOG_CARE` ("Log it") and `OPEN` ("Open chat").
`MESSAGE` has `OPEN` only. A `REMIND` action opens the conversation at `message_id` and calls care-log mode 2 with
`remind_at` and `source_message_id = message_id`; when `remind_at` is missing, unparsable or not in the future it
only opens the conversation. A `LOG_CARE` action calls care-log
mode 1 with `source = "notification"` and `source_message_id = message_id`.

Web Push (RFC 8291 `aes128gcm` encryption, RFC 8292 VAPID with `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`,
`VAPID_SUBJECT`): `TTL: 86400`, `Urgency: normal` (`high` for `CARE_PROMPT_REMIND` and `CARE_PROMPT`), body = the generic payload as JSON.
The service worker shows `title` and `body` with `tag` = `plant_id` and opens `/?message=<message_id>` on click.

Delivery outcome: success refreshes `last_seen_at`; APNs 410 or reason `BadDeviceToken` or `Unregistered`, and Web
Push 404 or 410, set `disabled_at`; other failures are logged. A channel whose secrets are missing is skipped with
one log line per tick.

## 10. Secrets and config

| Name | Where | Used by | Required |
|---|---|---|---|
| `ANTHROPIC_API_KEY` | Edge Function secret | chat, care-log, agent-tick | no: without it every text is the fallback |
| `ANTHROPIC_MODEL`, `ANTHROPIC_BASE_URL`, `ANTHROPIC_TIMEOUT_MS`, `ANTHROPIC_BUDGET_MS` | Edge Function secret | same | no (defaults as in chat v0.1.0) |
| `AGENT_TICK_SECRET` | Edge Function secret | agent-tick | yes for agent-tick (without it every call is 401) |
| `AGENT_TICK_ALLOW_NOW` | Edge Function secret | agent-tick | no; local testing only |
| `APNS_KEY_ID`, `APNS_TEAM_ID`, `APNS_PRIVATE_KEY` (PEM of the .p8 key) | Edge Function secret | agent-tick | no: APNs skipped when any is missing |
| `APNS_TOPIC` (default `app.olvar.dashboard`), `APNS_ENV` (`sandbox` or `production`, default `production`) | Edge Function secret | agent-tick | no |
| `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY` (base64url, P-256), `VAPID_SUBJECT` (`mailto:` or `https:` URL) | Edge Function secret | agent-tick | no: Web Push skipped when any is missing |
| `olvar_agent_tick_url`, `olvar_agent_tick_secret` | Supabase Vault | pg_cron job | no: the job does nothing without them |
| `EXPO_PUBLIC_VAPID_PUBLIC_KEY` | dashboard env | web push subscription | no: the app says push is not configured; in-app banners still work |

`SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY` / secret key and the publishable key are provided by the platform as for
chat v0.1.0.

## 11. Dashboard rules

- List the conversation from `chat_messages` ordered by `id`, newest page first (`id < cursor`, 50 per page), and
  follow INSERTs over realtime. Follow `care_events` INSERT and `insights` INSERT/UPDATE to refresh the Care and
  Insight widgets; refetch `plant_mood_v` on `readings` INSERT as today with `plant_status_v`.
- Plant messages are grouped (one avatar per group); `event` rows are centred system rows; `care_logged` rows sit on
  the user side. Show "Based on readings from HH:MM" when `based_on_reading_at` is set.
- Quick replies: the latest plant message's `payload.suggestions`.
- Unread: `chat_unread_v`; the divider sits before `first_unread_id`; call `mark_chat_read` with the latest id when
  the list is at the bottom; app badge and document title use `unread_count`.
- Mood: `plant_mood_v` only (headline, detail, colour from the mood key). Care: `care_overview`, `care_events`
  (history, paged by `occurred_at desc, id desc`). Settings: `agent_settings` (update with the owner's session).
- Care actions: care-log with a fresh `idempotency_key` per user action, reused on retries (offline queue like the
  chat retry). Optimistic rows are replaced by the response rows.
- Never show a "logged" card state that the server did not confirm; never invent mood texts.

## 12. Compatibility

- All changes are additive. v0.1.0 rows stay valid, readable and backfilled (2.1); v0.1.0 clients keep working:
  the old `chat` function's inserts are defaulted by trigger, and the v0.1.0 dashboard may show new rows as plain
  bubbles (it is not required to understand new kinds).
- New optional keys may be added to payloads and new columns to views in v1; consumers ignore unknown keys. New
  kinds, triggers or moods, or removing a key, require `agent.v2`.
- Deploy order: 1) gateway migrations, 2) Edge Functions and secrets, 3) dashboard web export and iOS build.
