// deno-lint-ignore no-import-prefix
import { createClient, type SupabaseClient } from "npm:@supabase/supabase-js@2.119.0";
import type { SupabaseEnv, VerifyUser } from "./auth.ts";

export type { SupabaseClient };

const NO_SESSION = { persistSession: false, autoRefreshToken: false };

export function createAdminClient(cfg: SupabaseEnv, fetchImpl?: typeof fetch): SupabaseClient {
  return createClient(cfg.url, cfg.secretKey, { auth: NO_SESSION, global: fetchImpl ? { fetch: fetchImpl } : {} });
}

export function createUserClient(
  cfg: Pick<SupabaseEnv, "url" | "publishableKey">,
  jwt: string,
  fetchImpl?: typeof fetch,
) {
  return createClient(cfg.url, cfg.publishableKey, {
    auth: NO_SESSION,
    global: { headers: { Authorization: `Bearer ${jwt}` }, ...(fetchImpl ? { fetch: fetchImpl } : {}) },
  });
}

export function claimsVerifier(admin: SupabaseClient): VerifyUser {
  return async (jwt) => {
    const { data, error } = await admin.auth.getClaims(jwt);
    if (error || !data?.claims?.sub || data.claims.role !== "authenticated") return null;
    return data.claims.sub;
  };
}

export async function canSeePlant(
  cfg: Pick<SupabaseEnv, "url" | "publishableKey">,
  jwt: string,
  plantId: string,
  fetchImpl?: typeof fetch,
): Promise<boolean> {
  const { data, error } = await createUserClient(cfg, jwt, fetchImpl).from("plants").select("id").eq("id", plantId)
    .limit(1);
  if (error) throw new Error(`plant lookup: ${error.message}`);
  return (data ?? []).length === 1;
}
