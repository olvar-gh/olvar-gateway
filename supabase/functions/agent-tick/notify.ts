import { apnsSender } from "../_shared/push/apns.ts";
import type { PushEnv, PushPayload, PushSender } from "../_shared/push/common.ts";
import { webSender } from "../_shared/push/web.ts";
import type { AgentStore } from "../_shared/store.ts";
import type { CarePromptPayload, ChatRow, DuePlant, ProactiveTrigger, PushSubscriptionRow } from "../_shared/types.ts";

export interface NotifyInput {
  message: ChatRow;
  plant: DuePlant;
  quietAtDelivery: () => Promise<boolean>;
}

export const HELD_FOR_QUIET = "held_for_quiet";
export type NotifyOutcome = number | typeof HELD_FOR_QUIET;
export type Notify = (input: NotifyInput) => Promise<NotifyOutcome>;

export interface NotifierDeps {
  store: Pick<AgentStore, "listPushSubscriptions" | "disablePushSubscription" | "touchPushSubscription">;
  env: PushEnv;
  now: Date;
  log: (event: Record<string, unknown>) => void;
  fetchImpl?: typeof fetch;
}

const setting = {
  welcome: "notify_morning",
  check_in: "notify_morning",
  summary: "notify_morning",
  mood_change: "notify_care",
  reminder: "notify_care",
  insight: "notify_weekly_insight",
} as const satisfies Record<ProactiveTrigger, keyof DuePlant>;

function notification({ plant, message }: NotifyInput): PushPayload | undefined {
  const trigger = message.trigger;
  if (
    message.role !== "plant" || message.plant_id !== plant.plant_id ||
    !trigger || trigger === "reply" || trigger === "care_thanks" || !plant[setting[trigger]]
  ) return;

  const chars = Array.from(message.content);
  const payload = {
    title: plant.nickname,
    body: chars.length > 178 ? chars.slice(0, 175).join("") + "..." : message.content,
    plant_id: plant.plant_id,
    message_id: message.id,
    trigger,
  };
  if (message.kind !== "care_prompt") return { ...payload, category: "MESSAGE" };
  const { actions, care_kind } = message.payload as CarePromptPayload;
  const remind_at = actions.find((a) => a.id === "remind" && a.remind_at)?.remind_at;
  return remind_at
    ? { ...payload, category: "CARE_PROMPT_REMIND", care_kind, remind_at }
    : { ...payload, category: "CARE_PROMPT", care_kind };
}

async function deliver(
  deps: NotifierDeps,
  send: PushSender,
  row: PushSubscriptionRow,
  payload: PushPayload,
  showOnLockScreen: boolean,
): Promise<number> {
  const context = { platform: row.platform, subscription_id: row.id, message_id: payload.message_id };
  let sent = false;
  try {
    const { outcome, status } = await send(row, payload, showOnLockScreen);
    if (outcome === "sent") {
      sent = true;
      await deps.store.touchPushSubscription(row.id, deps.now);
    } else if (outcome === "disable") {
      await deps.store.disablePushSubscription(row.id, deps.now);
    } else {
      deps.log({ event: "push_failed", ...context, status });
    }
  } catch {
    deps.log({ event: sent ? "push_touch_failed" : "push_failed", ...context });
  }
  return sent ? 1 : 0;
}

export function createNotifier(deps: NotifierDeps): Notify {
  let channels: Record<PushSubscriptionRow["platform"], PushSender | undefined> | undefined;
  return async (input) => {
    try {
      const payload = notification(input);
      if (!payload) return 0;
      if (!channels) {
        channels = {
          ios: apnsSender(deps.env, deps.fetchImpl),
          web: webSender(deps.env, deps.fetchImpl),
        };
        for (const [platform, sender] of Object.entries(channels)) {
          if (!sender) deps.log({ event: "notify_skipped", platform, reason: "missing_secrets" });
        }
      }
      if (!channels.ios && !channels.web) return 0;

      const { owner_id, show_on_lock_screen } = input.plant;
      const rows = await deps.store.listPushSubscriptions(owner_id);
      const recipients = rows.flatMap((row) => {
        const sender = channels?.[row.platform];
        return sender && row.owner_id === owner_id && row.disabled_at === null ? [{ row, sender }] : [];
      });
      if (recipients.length === 0) return 0;
      if (await input.quietAtDelivery()) {
        deps.log({ event: "push_held_for_quiet", message_id: input.message.id });
        return HELD_FOR_QUIET;
      }
      let count = 0;
      for (let i = 0; i < recipients.length; i += 8) {
        const batch = recipients.slice(i, i + 8).map(({ row, sender }) =>
          deliver(deps, sender, row, payload, show_on_lock_screen)
        );
        for (const sent of await Promise.all(batch)) count += sent;
      }
      return count;
    } catch {
      deps.log({ event: "notify_failed", message_id: input.message.id });
      return 0;
    }
  };
}
