# agent-tick

The proactive engine of contracts/agent.v1.md (sections 7.3 and 8). pg_cron calls it every 5 minutes; users never do
(`verify_jwt = false` in `supabase/config.toml`, the `x-agent-tick-secret` header must equal `AGENT_TICK_SECRET`,
compared in constant time).

| Module       | What it does                                                                                                                                                                                             |
| ------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `decide.ts`  | `decide({now, plant, reminders})`: the pure decision per plant (welcome, mood_change and the recovery note, reminders, summary, check-ins, insight), the skips with reasons, and the agent_state to save |
| `insight.ts` | `weeklyFinding`: one deterministic weekly finding from hourly and daily rollups and care events                                                                                                          |
| `compose.ts` | kind, payload (care cards, suggestions, held needs, ids), fallback text and Claude facts per plan                                                                                                        |
| `handler.ts` | HTTP gate, `runTick`: lease, dedupe-key lookup, Claude or fallback text, insert, reminder and insight bookkeeping, push hook, state                                                                      |
| `store.ts`   | `TickStore` extends the shared `AgentStore` with plant leases, the quiet-hours check and deduplication key lookup                                                                                        |
| `notify.ts`  | `createNotifier`: the push hook (`Notify`), delivers APNs and Web Push according to notification settings and skips unconfigured channels                                                                |
| `local.ts`   | local wall time to instant in the plant timezone, date arithmetic                                                                                                                                        |

## Schedule and Vault

Migration `20261214000300_agent_cron.sql` schedules `olvar-agent-tick` (`*/5 * * * *`), which runs
`agent_cron.agent_tick_dispatch()`. It reads two Vault entries and does nothing (no error) while either is missing:

```sql
select vault.create_secret('https://<project-ref>.supabase.co/functions/v1/agent-tick', 'olvar_agent_tick_url',
                           'agent-tick Edge Function URL for the olvar-agent-tick cron job');
select vault.create_secret('<same value as the AGENT_TICK_SECRET Edge Function secret>', 'olvar_agent_tick_secret',
                           'x-agent-tick-secret header for the olvar-agent-tick cron job');
```

Pause proactive messages with
`select cron.alter_job((select jobid from cron.job where jobname = 'olvar-agent-tick'),
active := false)`. Inspect the
calls in `net._http_response` and the function logs (`{"event": "agent_tick", ...}` once per tick).

## Idempotency

- Every proactive row has a `dedupe_key` (contract 3.4); keys that exist are skipped before Claude is asked, and the
  unique index turns a concurrent duplicate insert into a skip (no push).
- `agent_tick_claim` leases a plant for 240 s, so an overlapping tick skips it (`"trigger": null, "reason": "busy"`).
- A plant whose tick fails keeps its previous agent_state and is retried at the next tick.
- The database links each new reminder card to a pending reminder in the same transaction. A cancellation that wins the
  race rolls back the card and the tick reports `not_pending` without sending a push.
- A weekly insight with no message is reused on the next eligible tick. Its announcement and message link commit
  together.

## Choices inside the contract

- PostgreSQL supplies the local date, time and quiet-hours flag. If the Edge runtime disagrees on the UTC offset, the
  tick uses the database offset for scheduling and text. When the minute changes, `agent_quiet_at` rechecks the current
  settings in PostgreSQL before writing. A final check after subscription lookup runs even within the same minute.
  If quiet hours have started, the message stays in chat and the need goes into the morning summary.
- A check-in waits while the plant spoke unprompted (welcome, mood_change, summary) in the last hour or in the same
  tick, and is written later in its 2 hour window if that window is still open.
- Offline is recorded as the last mood only once it has lasted 30 minutes, so a short gap is never announced.
- The weekly finding prefers, in order: cold nights, dry air, short bright hours, faster drying on bright days, the
  watering rhythm, then a summary of measured averages.
- After 100 s of a tick every remaining text is the fallback (`error = "tick_budget"`), so it answers within the 150 s
  request limit; pg_net waits up to 120 s.

## Local run

After starting the local stack, set `LOCAL_SERVICE_ROLE_KEY` and `LOCAL_ANON_KEY` from its local credentials. Keep
`AGENT_TICK_ALLOW_NOW` unset on hosted projects.

```sh
supabase start && supabase db reset --local
SUPABASE_URL=http://127.0.0.1:54321 SUPABASE_SERVICE_ROLE_KEY="$LOCAL_SERVICE_ROLE_KEY" SUPABASE_ANON_KEY="$LOCAL_ANON_KEY" \
  AGENT_TICK_SECRET=local-secret AGENT_TICK_ALLOW_NOW=true \
  deno run --allow-net --allow-env supabase/functions/agent-tick/index.ts
curl -X POST localhost:8000 -H 'x-agent-tick-secret: local-secret' -d '{"now": "2026-12-08T09:05:00Z"}'
```

Without `ANTHROPIC_API_KEY` every text is the deterministic fallback. Tests:
`deno test --allow-net=127.0.0.1 supabase/functions/agent-tick`.
