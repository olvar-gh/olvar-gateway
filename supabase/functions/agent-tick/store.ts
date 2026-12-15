import { type AgentStore, type Db, StoreError, SupabaseAgentStore } from "../_shared/store.ts";

export interface TickStore extends AgentStore {
  quietAt(plantId: string, at: Date): Promise<boolean>;
  claimPlant(plantId: string, seconds: number): Promise<boolean>;
  releasePlant(plantId: string): Promise<void>;
  existingDedupeKeys(plantId: string, keys: readonly string[]): Promise<string[]>;
}

type PgError = { message: string; code?: string; details?: string | null } | null;

function check<T>(res: { data: T | null; error: PgError }, what: string): T {
  if (res.error) throw new StoreError(what, res.error.code, res.error.message, res.error.details);
  return res.data as T;
}

export class SupabaseTickStore extends SupabaseAgentStore implements TickStore {
  constructor(private readonly db: Db, log?: (event: Record<string, unknown>) => void) {
    super(db, log);
  }

  async quietAt(plantId: string, at: Date): Promise<boolean> {
    return check(
      await this.db.rpc("agent_quiet_at", { p_plant_id: plantId, p_now: at.toISOString() }),
      "agent_quiet_at",
    ) !== false;
  }

  async claimPlant(plantId: string, seconds: number): Promise<boolean> {
    return check(
      await this.db.rpc("agent_tick_claim", { p_plant_id: plantId, p_seconds: seconds }),
      "agent_tick_claim",
    ) === true;
  }

  async releasePlant(plantId: string): Promise<void> {
    check(await this.db.rpc("agent_tick_release", { p_plant_id: plantId }), "agent_tick_release");
  }

  async existingDedupeKeys(plantId: string, keys: readonly string[]): Promise<string[]> {
    if (keys.length === 0) return [];
    const rows = check(
      await this.db.from("chat_messages").select("dedupe_key").eq("plant_id", plantId).in("dedupe_key", keys),
      "dedupe keys",
    ) as { dedupe_key: string }[];
    return rows.map((r) => r.dedupe_key);
  }
}
