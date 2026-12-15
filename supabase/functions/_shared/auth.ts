export type VerifyUser = (jwt: string) => Promise<string | null>;

export function bearerToken(req: Request): string | null {
  return req.headers.get("Authorization")?.match(/^Bearer\s+(.+)$/i)?.[1] ?? null;
}

export async function authenticate(
  req: Request,
  verifyUser: VerifyUser,
): Promise<{ jwt: string; userId: string } | null> {
  const jwt = bearerToken(req);
  if (!jwt) return null;
  const userId = await verifyUser(jwt);
  return userId ? { jwt, userId } : null;
}

export function timingSafeEqual(a: string, b: string): boolean {
  const x = new TextEncoder().encode(a);
  const y = new TextEncoder().encode(b);
  const n = Math.max(x.length, y.length);
  let diff = x.length ^ y.length;
  for (let i = 0; i < n; i++) diff |= (x[i] ?? 0) ^ (y[i] ?? 0);
  return diff === 0 && x.length > 0;
}

type Env = { get(name: string): string | undefined };

export function namedKey(env: Env, envName: string, legacyName: string): string {
  const raw = env.get(envName);
  if (raw) {
    const keys = JSON.parse(raw) as Record<string, string>;
    if (keys.default) return keys.default;
  }
  const legacy = env.get(legacyName);
  if (legacy) return legacy;
  throw new Error(`${envName} is not set`);
}

export interface SupabaseEnv {
  url: string;
  publishableKey: string;
  secretKey: string;
}

export function supabaseEnv(env: Env): SupabaseEnv {
  const url = env.get("SUPABASE_URL");
  if (!url) throw new Error("SUPABASE_URL is not set");
  return {
    url,
    publishableKey: namedKey(env, "SUPABASE_PUBLISHABLE_KEYS", "SUPABASE_ANON_KEY"),
    secretKey: namedKey(env, "SUPABASE_SECRET_KEYS", "SUPABASE_SERVICE_ROLE_KEY"),
  };
}
