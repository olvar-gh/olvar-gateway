import type { CareKind, ProactiveTrigger, PushSubscriptionRow } from "../types.ts";

type PushActionData =
  | { category: "CARE_PROMPT_REMIND"; care_kind: CareKind; remind_at: string }
  | { category: "CARE_PROMPT"; care_kind: CareKind; remind_at?: never }
  | { category: "MESSAGE"; care_kind?: never; remind_at?: never };

export type PushCategory = PushActionData["category"];

export function isCarePromptCategory(category: PushCategory): boolean {
  return category !== "MESSAGE";
}

export type PushPayload = PushActionData & {
  title: string;
  body: string;
  plant_id: string;
  message_id: number;
  trigger: ProactiveTrigger;
};

export type PushSender = (
  subscription: PushSubscriptionRow,
  payload: PushPayload,
  showOnLockScreen: boolean,
) => Promise<{ status: number; outcome: "sent" | "disable" | "failed" }>;

export interface PushEnv {
  get(name: string): string | undefined;
}

export const utf8 = new TextEncoder();
export const signingCurve = { name: "ECDSA", namedCurve: "P-256" };

export function encode(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

export function decode(value: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(atob(value.replaceAll("-", "+").replaceAll("_", "/")), (c) => c.charCodeAt(0));
}

export async function jwt(key: CryptoKey, header: Record<string, string>, claims: Record<string, string | number>) {
  const head = encode(utf8.encode(JSON.stringify({ alg: "ES256", ...header })));
  const body = encode(utf8.encode(JSON.stringify(claims)));
  const input = `${head}.${body}`;
  const signature = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, utf8.encode(input));
  return `${input}.${encode(new Uint8Array(signature))}`;
}
