import { anthropicConfigFromEnv } from "../_shared/anthropic.ts";
import { supabaseEnv } from "../_shared/auth.ts";
import { claimsVerifier, createAdminClient } from "../_shared/supabase.ts";
import { SupabaseAgentStore } from "../_shared/store.ts";
import { createHandler, withErrorBoundary } from "./handler.ts";
import { SupabaseStore } from "./store.ts";

const env = supabaseEnv(Deno.env);
const admin = createAdminClient(env);

const handler = createHandler({
  store: new SupabaseStore(env, admin, new SupabaseAgentStore(admin)),
  verifyUser: claimsVerifier(admin),
  anthropic: anthropicConfigFromEnv(Deno.env),
});

Deno.serve(withErrorBoundary(handler));
