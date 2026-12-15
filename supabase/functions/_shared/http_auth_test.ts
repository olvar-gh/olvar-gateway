import { assert, assertEquals, assertThrows } from "@std/assert";
import { authenticate, bearerToken, namedKey, supabaseEnv, timingSafeEqual } from "./auth.ts";
import { CORS, errorResponse, isUuid, json, methodGate, readJsonObject, withErrorBoundary } from "./http.ts";

const req = (init: RequestInit = {}, body?: string) =>
  new Request("http://localhost/functions/v1/x", { method: "POST", ...init, body });

const env = (vars: Record<string, string>) => ({ get: (k: string) => vars[k] });

Deno.test("methodGate: 204 preflight with CORS, 405 for other methods, null for POST", async () => {
  const pre = methodGate(new Request("http://localhost/", { method: "OPTIONS" }))!;
  assertEquals(pre.status, 204);
  assertEquals(pre.headers.get("access-control-allow-origin"), "*");
  assertEquals(pre.headers.get("access-control-allow-headers"), "authorization, x-client-info, apikey, content-type");
  assertEquals(pre.headers.get("access-control-allow-methods"), "POST, OPTIONS");
  const get = methodGate(new Request("http://localhost/", { method: "GET" }))!;
  assertEquals([get.status, await get.json()], [405, { error: "method_not_allowed" }]);
  assertEquals(methodGate(req()), null);
});

Deno.test("json and errorResponse: CORS, content type, extra fields and headers", async () => {
  const r = errorResponse(429, "rate_limited", { retry_after: 5 }, { "Retry-After": "5" });
  assertEquals(r.status, 429);
  assertEquals(r.headers.get("retry-after"), "5");
  assertEquals(r.headers.get("content-type"), "application/json");
  assertEquals(r.headers.get("access-control-allow-origin"), CORS["Access-Control-Allow-Origin"]);
  assertEquals(await r.json(), { error: "rate_limited", retry_after: 5 });
  assertEquals(await json(200, { ok: true }).json(), { ok: true });
});

Deno.test("readJsonObject: null for invalid JSON, {} for valid non-objects, the object otherwise", async () => {
  assertEquals(await readJsonObject(req({}, "{not json")), null);
  assertEquals(await readJsonObject(req({}, "")), null);
  assertEquals(await readJsonObject(req({}, "[1,2]")), {});
  assertEquals(await readJsonObject(req({}, "null")), {});
  assertEquals(await readJsonObject(req({}, '"x"')), {});
  assertEquals(await readJsonObject(req({}, '{"a":1}')), { a: 1 });
});

Deno.test("isUuid: canonical uuids only", () => {
  assert(isUuid("00000000-0000-4000-8000-0000000000b1"));
  assert(isUuid("AAAAAAAA-0000-4000-8000-000000000001"));
  assert(!isUuid("not-a-uuid"));
  assert(!isUuid(42));
  assert(!isUuid(undefined));
});

Deno.test("withErrorBoundary: a throw becomes 500 internal and is logged under the function name", async () => {
  const lines: string[] = [];
  const h = withErrorBoundary(() => Promise.reject(new Error("secret detail")), "care_log", (l) => lines.push(l));
  const res = await h(req());
  assertEquals([res.status, await res.json()], [500, { error: "internal" }]);
  assertEquals(JSON.parse(lines[0]), { event: "care_log_error", error: "secret detail" });
});

Deno.test("bearerToken and authenticate", async () => {
  assertEquals(bearerToken(req({ headers: { Authorization: "Bearer abc.def" } })), "abc.def");
  assertEquals(bearerToken(req({ headers: { Authorization: "bearer   xyz" } })), "xyz");
  assertEquals(bearerToken(req({ headers: { Authorization: "Basic abc" } })), null);
  assertEquals(bearerToken(req()), null);
  const verify = (jwt: string) => Promise.resolve(jwt === "good" ? "user-1" : null);
  assertEquals(await authenticate(req({ headers: { Authorization: "Bearer good" } }), verify), {
    jwt: "good",
    userId: "user-1",
  });
  assertEquals(await authenticate(req({ headers: { Authorization: "Bearer bad" } }), verify), null);
  assertEquals(await authenticate(req(), verify), null);
});

Deno.test("timingSafeEqual: equal non-empty strings only", () => {
  assert(timingSafeEqual("s3cret-value", "s3cret-value"));
  assert(!timingSafeEqual("s3cret-value", "s3cret-valuf"));
  assert(!timingSafeEqual("s3cret", "s3cret-value"));
  assert(!timingSafeEqual("", ""));
  assert(!timingSafeEqual("abc", ""));
  assert(timingSafeEqual("물주기", "물주기"));
});

Deno.test("namedKey and supabaseEnv: JSON key maps first, legacy variables second", () => {
  const e = env({
    SUPABASE_URL: "http://127.0.0.1:54321",
    SUPABASE_SECRET_KEYS: JSON.stringify({ default: "sb_secret_x" }),
    SUPABASE_ANON_KEY: "legacy-anon",
  });
  assertEquals(namedKey(e, "SUPABASE_SECRET_KEYS", "SUPABASE_SERVICE_ROLE_KEY"), "sb_secret_x");
  assertEquals(supabaseEnv(e), {
    url: "http://127.0.0.1:54321",
    publishableKey: "legacy-anon",
    secretKey: "sb_secret_x",
  });
  assertThrows(() => namedKey(env({}), "SUPABASE_SECRET_KEYS", "SUPABASE_SERVICE_ROLE_KEY"), Error, "is not set");
  assertThrows(
    () => supabaseEnv(env({ SUPABASE_ANON_KEY: "a", SUPABASE_SERVICE_ROLE_KEY: "b" })),
    Error,
    "SUPABASE_URL",
  );
});
