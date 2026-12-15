import { anthropicConfigFromEnv } from "../_shared/anthropic.ts";
import { supabaseEnv } from "../_shared/auth.ts";
import { withErrorBoundary } from "../_shared/http.ts";
import { createAdminClient } from "../_shared/supabase.ts";
import { createHandler } from "./handler.ts";
import { createNotifier } from "./notify.ts";
import { SupabaseTickStore } from "./store.ts";

const admin = createAdminClient(supabaseEnv(Deno.env));

const handler = createHandler({
  store: new SupabaseTickStore(admin),
  secret: Deno.env.get("AGENT_TICK_SECRET"),
  allowNow: Deno.env.get("AGENT_TICK_ALLOW_NOW") === "true",
  anthropic: anthropicConfigFromEnv(Deno.env),
  makeNotifier: (deps) => createNotifier({ ...deps, env: Deno.env }),
});

Deno.serve(withErrorBoundary(handler, "agent_tick"));
