# Shared Edge Function modules

Reusable Deno modules for `chat`, `care-log` and `agent-tick`, implementing `contracts/agent.v1.md`. The folder starts
with an underscore, so the Supabase CLI bundles it into the functions that import it and never deploys it as a function.

| Module           | What it gives you                                                                                                                                                                                                                                                                                     |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `types.ts`       | Row and payload types of the contract (chat messages, care events, settings, reminders, insights, mood, care overview, `agent_due_plants` rows), the mood, care kind and trigger lists, `needsCare`                                                                                                   |
| `http.ts`        | CORS headers, `json`, `errorResponse`, `methodGate` (204 preflight, 405), `readJsonObject`, `isUuid`, `withErrorBoundary` (500 `internal`)                                                                                                                                                            |
| `auth.ts`        | `bearerToken`, `authenticate`, `timingSafeEqual` (agent-tick secret), `namedKey`, `supabaseEnv`                                                                                                                                                                                                       |
| `supabase.ts`    | `createAdminClient`, `createUserClient`, `claimsVerifier`, `canSeePlant` (the only module that imports supabase-js)                                                                                                                                                                                   |
| `store.ts`       | `AgentStore` interface and `SupabaseAgentStore` (service role): plant, context loading, mood, care overview, care events, settings, messages, `care_log_apply`, `reminder_set`, reminders, agent state, insights, reading summaries, push subscriptions; `StoreError` carries the database error code |
| `anthropic.ts`   | The Anthropic Messages API client, moved from chat without behaviour change                                                                                                                                                                                                                           |
| `generate.ts`    | `writeText`: Claude with one retry within the budget, em dashes stripped, or the deterministic fallback with `error` set                                                                                                                                                                              |
| `voice.ts`       | `plantSystemPrompt`, `buildPrompt`, `buildProactivePrompt`, `proactiveInstruction`, `MOOD_TONE`, `TONE_RULES`, `TRIGGER_GOALS`, `stripEmDashes`                                                                                                                                                       |
| `context.ts`     | `buildContextBlock` (local time, mood, status, readings, care streak, recent and upcoming care), `contextLine` / `contextLines` / `contextLinesBlock` for proactive, care_logged and event rows                                                                                                       |
| `fallbacks.ts`   | `fallbackText(trigger, facts)` for every trigger and mood, and the v0.1.0 chat `fallbackReply`                                                                                                                                                                                                        |
| `suggestions.ts` | `suggestionsFor`: 0 to 2 quick replies from the mood and the conversation                                                                                                                                                                                                                             |
| `care.ts`        | Canonical kind order, `careEventLabel` (twin of SQL `care_event_label`), `careLoggedContent`, `careThanksPhrase`, `careCardFor` and `carePromptPayload` for care_prompt cards                                                                                                                         |
| `time.ts`        | Local date and time helpers in the plant's timezone, `inQuietHours` (contract 2.3)                                                                                                                                                                                                                    |

## Care history and retries

Nightly retention and changes to sensor links or care settings save completed local days once in
`agent_private.care_day_records`. Late readings cannot revise them. The unfinished day uses the current settings
and linked sensor, including enough history to track a need across midnight.

If a keyed care request commits but its reply is missing, the retry uses the original event IDs and a deterministic
thank-you. A unique index on those IDs per plant makes concurrent retries converge on one reply without spending another
model call.

## Composing a function

```ts
const gate = methodGate(req);
if (gate) return gate;
const caller = await authenticate(req, claimsVerifier(admin));
if (!caller) return errorResponse(401, "unauthorized");
const store = new SupabaseAgentStore(admin);
const ctx = await store.loadPlantContext(plantId, now);
const voice = {
  nickname: ctx.nickname,
  commonName: ctx.commonName,
  scientificName: ctx.scientificName,
  mood: ctx.mood?.mood ?? null,
};
const prompt = buildProactivePrompt(voice, buildContextBlock({ ...ctx, now }), "care_thanks", { facts });
const text = await writeText(anthropic, prompt, fallbackText("care_thanks", { kinds, streakDays }), { log });
await store.insertPlantMessage({
  ...text,
  plant_id: plantId,
  role: "plant",
  kind: "text",
  trigger: "care_thanks",
  payload: { care_event_ids },
  based_on_reading_at: ctx.latest?.recorded_at ?? null,
});
```

## Tests

Tests never import supabase-js (`supabase.ts`): stores are faked through the `AgentStore` interface or the structural
`Db` type, so `deno test --allow-net=127.0.0.1 supabase/functions` runs without npm packages.
