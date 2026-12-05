// Blink POS offline sync — one handler per operation kind. Stage 0 has only the health check;
// stage 1 adds "sale.create" etc. here, each calling the same code as its online endpoint.
import type { OpHandler } from "./pos-sync";

export const SYNC_HANDLERS: Record<string, OpHandler> = {
  /** "Send test record" in the sync centre: proves queue -> push -> record -> result. */
  "sync.ping": async (ctx) => ({ status: "applied", result: { received_at: new Date().toISOString(), occurred_at: ctx.occurredAt } }),
};
