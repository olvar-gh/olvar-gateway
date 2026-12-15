import type { SupabaseEnv } from "../_shared/auth.ts";
import { canSeePlant, type SupabaseClient } from "../_shared/supabase.ts";
import type { PlantContext } from "../_shared/context.ts";
import type { AgentStore } from "../_shared/store.ts";
import type { ChatRow } from "../_shared/types.ts";
import { AdmitError, type NewReply, type Store } from "./handler.ts";
import { HISTORY_PAIRS, MAX_CONTEXT_LINES } from "./history.ts";

function check<T>(res: { data: T | null; error: { message: string } | null }, what: string): T {
  if (res.error) throw new Error(`${what}: ${res.error.message}`);
  return res.data as T;
}

export class SupabaseStore implements Store {
  constructor(
    private readonly env: Pick<SupabaseEnv, "url" | "publishableKey">,
    private readonly admin: SupabaseClient,
    private readonly agent: AgentStore,
  ) {}

  canSeePlant(jwt: string, plantId: string): Promise<boolean> {
    return canSeePlant(this.env, jwt, plantId);
  }

  async admit(ownerId: string, plantId: string, content: string): Promise<ChatRow> {
    const { data, error } = await this.admin
      .rpc("chat_admit", { p_owner_id: ownerId, p_plant_id: plantId, p_content: content })
      .single();
    if (error) {
      if (error.code === "P0002") throw new AdmitError("not_found");
      if (error.code === "P0429") throw new AdmitError("rate_limited", Number(error.details) || 60);
      if (error.code === "22023") throw new AdmitError("invalid");
      throw new Error(`chat_admit: ${error.message}`);
    }
    return data as ChatRow;
  }

  loadContext(plantId: string, now: Date): Promise<Omit<PlantContext, "now">> {
    return this.agent.loadPlantContext(plantId, now);
  }

  async loadHistory(plantId: string, beforeId: number): Promise<ChatRow[]> {
    const [replies, context] = await Promise.all([
      this.admin.from("chat_messages").select("*")
        .eq("plant_id", plantId).eq("role", "plant").eq("trigger", "reply").lt("reply_to", beforeId)
        .order("reply_to", { ascending: false }).limit(HISTORY_PAIRS + 1)
        .then((r) => check(r, "history replies") as ChatRow[]),
      this.agent.listContextMessages(plantId, beforeId, MAX_CONTEXT_LINES),
    ]);
    if (replies.length === 0) return context;
    const questions = check(
      await this.admin.from("chat_messages").select("*").in("id", replies.map((r) => r.reply_to!)),
      "history questions",
    ) as ChatRow[];
    return [...questions, ...replies, ...context];
  }

  async insertReply(row: NewReply): Promise<ChatRow> {
    return check(await this.admin.from("chat_messages").insert(row).select("*").single(), "insert reply") as ChatRow;
  }
}
