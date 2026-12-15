import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import type { ChatRow } from "../_shared/types.ts";
import { anchoredHistory, promptHistory } from "./history.ts";

const PLANT = "00000000-0000-4000-8000-0000000000b1";

function row(id: number, role: "user" | "plant", content: string, replyTo: number | null = null): ChatRow {
  return {
    id,
    plant_id: PLANT,
    role,
    kind: "text",
    payload: {},
    trigger: role === "plant" ? "reply" : null,
    dedupe_key: null,
    content,
    created_at: new Date(Date.UTC(2026, 10, 16, 0, 0, id)).toISOString(),
    based_on_reading_at: null,
    reply_to: replyTo,
    model: null,
    tokens_in: null,
    tokens_out: null,
    error: null,
  };
}

function assertAlternates(turns: { role: string }[]) {
  turns.forEach((t, i) => assertEquals(t.role, i % 2 === 0 ? "user" : "assistant", `turn ${i}`));
  assertEquals(turns.at(-1)!.role, "user");
}

Deno.test("history: completed pairs in user-id order, then the admitted message last", () => {
  const rows = [row(1, "user", "q1"), row(3, "user", "q2"), row(4, "plant", "a2", 3), row(2, "plant", "a1", 1)];
  const admitted = row(5, "user", "q3");
  const turns = anchoredHistory([...rows, admitted], admitted);
  assertEquals(turns.map((t) => t.content), ["q1", "a1", "q2", "a2", "q3"]);
  assertAlternates(turns);
});

Deno.test("history: overlapping requests A then B, both admitted before either is answered", () => {
  const done = [row(1, "user", "hello"), row(2, "plant", "hi!", 1)];
  const a = row(3, "user", "How are you?");
  const b = row(4, "user", "물 줘야 해?");
  const all = [...done, a, b];

  const forA = anchoredHistory(all, a);
  assertEquals(forA.map((t) => t.content), ["hello", "hi!", "How are you?"]);
  assertAlternates(forA);

  const forB = anchoredHistory(all, b);
  assertEquals(forB.map((t) => t.content), ["hello", "hi!", "물 줘야 해?"]);
  assert(!forB.some((t) => t.content === a.content), "B must not see A's unanswered question");
  assertAlternates(forB);
});

Deno.test("history: a later answer to an older question does not leak a newer pair into A's prompt", () => {
  const a = row(1, "user", "A");
  const b = row(2, "user", "B");
  const bReply = row(3, "plant", "answer B", 2);
  const turns = anchoredHistory([a, b, bReply], a);
  assertEquals(turns.map((t) => t.content), ["A"]);
});

Deno.test("history: keeps only the last 10 completed pairs and skips failed requests", () => {
  const rows: ChatRow[] = [];
  let id = 1;
  for (let i = 0; i < 12; i++) {
    const q = row(id++, "user", `q${i}`);
    rows.push(q);
    if (i !== 5) rows.push(row(id++, "plant", `a${i}`, q.id));
  }
  const admitted = row(id, "user", "now");
  const turns = anchoredHistory([...rows, admitted], admitted);
  assertEquals(turns.length, 21);
  assertEquals(turns[0].content, "q1");
  assert(!turns.some((t) => t.content === "q5"));
  assertAlternates(turns);
});

function ctxRow(id: number, over: Partial<ChatRow>): ChatRow {
  return { ...row(id, "plant", "x"), trigger: "check_in", ...over };
}

Deno.test("promptHistory: proactive, care_logged and event rows become context lines, never turns", () => {
  const rows: ChatRow[] = [
    ctxRow(1, { trigger: "welcome", content: "Hi, I'm Sparks!" }),
    row(2, "user", "hello"),
    row(3, "plant", "hi!", 2),
    ctxRow(4, {
      trigger: "mood_change",
      kind: "care_prompt",
      content: "I'm a little thirsty.",
      payload: { title: "Water me today?" },
    }),
    ctxRow(5, { role: "event", kind: "event", trigger: null, content: "Watered, 09:05" }),
    ctxRow(6, { role: "user", kind: "care_logged", trigger: null, content: "Logged: watered" }),
    ctxRow(7, { trigger: "care_thanks", content: "Thank you for the water!" }),
  ];
  const admitted = row(8, "user", "how are you now?");
  const { turns, lines } = promptHistory([...rows, admitted], admitted, "UTC");
  assertEquals(turns.map((t) => t.content), ["hello", "hi!", "how are you now?"]);
  assertAlternates(turns);
  assertEquals(lines, [
    "[you, welcome Mon Nov 16 00:00] Hi, I'm Sparks!",
    "[you, mood_change Mon Nov 16 00:00] I'm a little thirsty. (card: Water me today?)",
    "[event Mon Nov 16 00:00] Watered",
    "[care_logged Mon Nov 16 00:00] Logged: watered",
    "[you, care_thanks Mon Nov 16 00:00] Thank you for the water!",
  ]);
  assertEquals(turns, anchoredHistory([...rows, admitted], admitted), "the turns are exactly anchoredHistory");
});

Deno.test("promptHistory: a care_logged user row is never answered as a question, and later rows are excluded", () => {
  const card = ctxRow(1, { role: "user", kind: "care_logged", trigger: null, content: "Logged: watered" });
  const admitted = row(2, "user", "thanks");
  const later = ctxRow(3, { trigger: "check_in", content: "Good evening!" });
  const { turns, lines } = promptHistory([card, admitted, later], admitted, "UTC");
  assertEquals(turns, [{ role: "user", content: "thanks" }]);
  assertEquals(lines, ["[care_logged Mon Nov 16 00:00] Logged: watered"]);
});

Deno.test("promptHistory: with more than 10 pairs the context window starts at the oldest included question", () => {
  const rows: ChatRow[] = [ctxRow(1, { trigger: "welcome", content: "too old" })];
  let id = 2;
  for (let i = 0; i < 11; i++) {
    const q = row(id++, "user", `q${i}`);
    rows.push(q, row(id++, "plant", `a${i}`, q.id));
    if (i === 0) rows.push(ctxRow(id++, { role: "event", kind: "event", trigger: null, content: "Misted, 10:00" }));
  }
  rows.push(ctxRow(id++, { trigger: "check_in", content: "inside" }));
  const admitted = row(id, "user", "now");
  const { turns, lines } = promptHistory([...rows, admitted], admitted, "UTC");
  assertEquals(turns[0].content, "q1");
  assertEquals(lines.length, 1);
  assertStringIncludes(lines[0], "inside");
});

Deno.test("anchoredHistory: a proactive plant row never pairs with a user question", () => {
  const q = row(1, "user", "hello?");
  const proactive = ctxRow(2, { trigger: "check_in", content: "Good evening!" });
  const admitted = row(3, "user", "now");
  assertEquals(anchoredHistory([q, proactive, admitted], admitted).map((t) => t.content), ["now"]);
});
