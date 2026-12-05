// Blink POS offline — rescue file upload (routes/pos/sync POST /rescue). Pure helpers; the route does the I/O.
import type { OpResult } from "./pos-sync";

export const RESCUE_FORMAT = "blink-pos-rescue";
export const RESCUE_VERSION = 1;
/** Operations per request. The POS slices a bigger file; Vercel caps a request body at 4.5 MB. */
export const RESCUE_MAX_OPS = 500;
export const RESCUE_MAX_BYTES = 4_000_000;

/**
 * The `deviceNow` to give `correctOccurredAt` for a rescue upload. A file is uploaded long after it was written, so
 * `server_now − file_time` would be nonsense; what matters is how far the till's clock was from Blink's when the till
 * last talked to Blink (`skewMs` = Blink minus the till). No skew known = trust the till's dates as written.
 */
export function rescueDeviceNow(serverNow: Date, skewMs: number | null | undefined): string {
  const skew = typeof skewMs === "number" && Number.isFinite(skewMs) ? skewMs : 0;
  return new Date(serverNow.getTime() - skew).toISOString();
}

export interface RescueSummary {
  applied: number;
  duplicate: number;
  review: number;
  rejected: number;
  retry: number;
}

export function summarize(results: Pick<OpResult, "op_id" | "status" | "duplicate">[]): RescueSummary {
  const s: RescueSummary = { applied: 0, duplicate: 0, review: 0, rejected: 0, retry: 0 };
  for (const r of results) {
    if (r.status === "retry") s.retry++;
    else if (r.duplicate) s.duplicate++;
    else if (r.status === "applied") s.applied++;
    else if (r.status === "review") s.review++;
    else s.rejected++;
  }
  return s;
}
