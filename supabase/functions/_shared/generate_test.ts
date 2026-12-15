import { assertEquals } from "@std/assert";
import type { AnthropicConfig, Prompt } from "./anthropic.ts";
import { writeText } from "./generate.ts";

const PROMPT: Prompt = { system: "s", messages: [{ role: "user", content: "hi" }] };

function cfg(replies: (() => Response)[], apiKey = "test-key"): AnthropicConfig & { calls: () => number } {
  let calls = 0;
  return {
    baseUrl: "http://anthropic.test",
    apiKey,
    model: "claude-sonnet-5-5",
    timeoutMs: 1000,
    fetch: () => {
      calls++;
      const next = replies.shift();
      return Promise.resolve(next ? next() : new Response("none", { status: 500 }));
    },
    sleep: () => Promise.resolve(),
    calls: () => calls,
  };
}

const answer = (text: string) => () =>
  Response.json({
    model: "claude-sonnet-5-5",
    content: [{ type: "text", text }],
    stop_reason: "end_turn",
    usage: { input_tokens: 10, output_tokens: 5 },
  });

Deno.test("writeText: Claude's text with em dashes stripped and the token counts", async () => {
  const c = cfg([answer("Thank you \u2014 that was lovely.")]);
  const out = await writeText(c, PROMPT, "fallback");
  assertEquals(out, {
    content: "Thank you, that was lovely.",
    model: "claude-sonnet-5-5",
    tokens_in: 10,
    tokens_out: 5,
    error: null,
  });
});

Deno.test("writeText: failures give the fallback with the error and one log line with the caller's fields", async () => {
  const logs: Record<string, unknown>[] = [];
  const c = cfg([() => new Response("busy", { status: 503 }), () => new Response("busy", { status: 503 })]);
  const out = await writeText(c, PROMPT, "Thank you for the water!", {
    log: (e) => logs.push(e),
    logFields: { plant_id: "p1", trigger: "care_thanks" },
  });
  assertEquals(out, {
    content: "Thank you for the water!",
    model: null,
    tokens_in: null,
    tokens_out: null,
    error: "http 503",
  });
  assertEquals(logs, [{ event: "anthropic_failed", plant_id: "p1", trigger: "care_thanks", error: "http 503" }]);
  assertEquals(c.calls(), 2);
});

Deno.test("writeText: without ANTHROPIC_API_KEY no call is made and the fallback is stored", async () => {
  const c = cfg([answer("never")], "");
  const out = await writeText(c, PROMPT, "Good morning!", { log: () => {} });
  assertEquals([out.content, out.error, c.calls()], ["Good morning!", "ANTHROPIC_API_KEY is not set", 0]);
});

Deno.test("writeText: skipReason skips Claude (for example a daily cap)", async () => {
  const c = cfg([answer("never")]);
  const out = await writeText(c, PROMPT, "Thanks!", { skipReason: "claude_daily_cap", log: () => {} });
  assertEquals([out.content, out.error, c.calls()], ["Thanks!", "claude_daily_cap", 0]);
});

Deno.test("writeText: maxChars cuts at a sentence end when possible, else with an ellipsis", async () => {
  const long = "First sentence here. Second sentence is much longer than the limit allows.";
  const out = await writeText(cfg([answer(long)]), PROMPT, "f", { maxChars: 40 });
  assertEquals(out.content, "First sentence here.");
  const word = await writeText(cfg([answer("x".repeat(50))]), PROMPT, "f", { maxChars: 20 });
  assertEquals(word.content, `${"x".repeat(17)}...`);
});

Deno.test("writeText: 280 code points fit even with an emoji", async () => {
  const text = `${"a".repeat(276)}🌱abc`;
  const out = await writeText(cfg([answer(text)]), PROMPT, "f", { maxChars: 280 });
  assertEquals(out.content, text);
});

Deno.test("writeText: the ellipsis preserves a whole emoji in replies and fallbacks", async () => {
  const prefix = `${"a".repeat(276)}🌱`;
  const text = `${prefix}abc🌱`;
  const reply = await writeText(cfg([answer(text)]), PROMPT, "f", { maxChars: 280 });
  const fallback = await writeText(cfg([], ""), PROMPT, text, { maxChars: 280, log: () => {} });
  for (const { content } of [reply, fallback]) {
    assertEquals(content.isWellFormed(), true);
    assertEquals(Array.from(content).length, 280);
    assertEquals(content, `${prefix}...`);
  }
});

Deno.test("writeText: malformed fallback text and limits shorter than the ellipsis", async () => {
  const fallback = (maxChars: number) => writeText(cfg([], ""), PROMPT, "a\uD800b", { maxChars, log: () => {} });
  assertEquals((await fallback(3)).content.isWellFormed(), true);
  assertEquals(Array.from((await fallback(2)).content).length, 2);
});
