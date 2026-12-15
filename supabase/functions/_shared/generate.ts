import { type AnthropicConfig, AnthropicError, completeWithRetry, type Prompt } from "./anthropic.ts";
import { stripEmDashes } from "./voice.ts";

export interface WrittenText {
  content: string;
  model: string | null;
  tokens_in: number | null;
  tokens_out: number | null;
  error: string | null;
}

export interface WriteOptions {
  startedAt?: number;
  maxChars?: number;
  log?: (event: Record<string, unknown>) => void;
  logFields?: Record<string, unknown>;
  skipReason?: string;
}

function cap(text: string, max: number): string {
  const clean = text.toWellFormed();
  const chars = Array.from(clean);
  if (chars.length <= max) return clean;
  if (max <= 3) return ".".repeat(max);
  const cut = chars.slice(0, max - 3);
  const end = cut.findLastIndex((char, i) => ".!?".includes(char) && cut[i + 1] === " ");
  return end >= max / 3 ? cut.slice(0, end + 1).join("") : `${cut.join("").trimEnd()}...`;
}

export async function writeText(
  cfg: AnthropicConfig,
  prompt: Prompt,
  fallback: string,
  opts: WriteOptions = {},
): Promise<WrittenText> {
  const max = Math.max(0, Math.min(2000, Math.floor(opts.maxChars ?? 2000)));
  const fail = (error: string): WrittenText => {
    (opts.log ?? ((e) => console.log(JSON.stringify(e))))({ event: "anthropic_failed", ...opts.logFields, error });
    return { content: cap(stripEmDashes(fallback), max), model: null, tokens_in: null, tokens_out: null, error };
  };
  if (opts.skipReason) return fail(opts.skipReason);
  try {
    const c = await completeWithRetry(cfg, prompt, opts.startedAt);
    return {
      content: cap(stripEmDashes(c.content), max),
      model: c.model,
      tokens_in: c.tokensIn,
      tokens_out: c.tokensOut,
      error: null,
    };
  } catch (e) {
    return fail(e instanceof AnthropicError ? e.message : `unexpected: ${(e as Error).message}`);
  }
}
