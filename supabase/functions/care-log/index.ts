import { anthropicConfigFromEnv } from "../_shared/anthropic.ts";
import { supabaseEnv } from "../_shared/auth.ts";
import { withErrorBoundary } from "../_shared/http.ts";
import { SupabaseAgentStore } from "../_shared/store.ts";
import { canSeePlant, claimsVerifier, createAdminClient } from "../_shared/supabase.ts";
import { createHandler } from "./handler.ts";

const env = supabaseEnv(Deno.env);
const admin = createAdminClient(env);

const handler = createHandler({
  verifyUser: claimsVerifier(admin),
  canSeePlant: (jwt, plantId) => canSeePlant(env, jwt, plantId),
  store: new SupabaseAgentStore(admin),
  anthropic: anthropicConfigFromEnv(Deno.env),
  async priorLogs(plantId, eventId, since) {
    const { count, error } = await admin.from("chat_messages").select("id", { head: true, count: "exact" })
      .eq("plant_id", plantId).eq("role", "event").lt("id", eventId).gte("created_at", since.toISOString());
    if (error || count === null) throw new Error("Cannot count care logs");
    return count;
  },
  async findThanks(plantId, eventIds) {
    const { data, error } = await admin.from("chat_messages").select("*")
      .eq("plant_id", plantId).eq("trigger", "care_thanks")
      .contains("payload", { care_event_ids: eventIds }).maybeSingle();
    if (error) throw new Error("Cannot read care_thanks");
    return data;
  },
});

Deno.serve(withErrorBoundary(handler, "care_log"));
