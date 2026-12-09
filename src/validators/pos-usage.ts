// Blink POS usage statistics — request/response schemas (routes/pos/usage.ts, routes/pos-usage/admin.ts; rules in lib/pos-usage.ts).
import { z } from "../openapi";
import { USAGE_DAY_RE, USAGE_KEY_RE, USAGE_MAX_EVENTS } from "../lib/pos-usage";

const day = z.string().regex(USAGE_DAY_RE).openapi({ example: "2026-12-18" });

export const posUsageEvent = z
  .object({
    kind: z.enum(["page", "feature"]),
    key: z.string().min(1).max(80).regex(USAGE_KEY_RE).openapi({ example: "/suppliers/[id]" }),
    day,
    count: z.number().int().min(1).max(10000),
  })
  .openapi("PosUsageEvent");

export const posUsageBody = z
  .object({ events: z.array(posUsageEvent).max(USAGE_MAX_EVENTS) })
  .openapi("PosUsageBody", { description: "Counts accumulated on the till per day, kind and key. No personal data: keys are fixed identifiers." });

export const PosUsageResponse = z.object({ accepted: z.number().int() }).openapi("PosUsageResponse");

export const posUsageReportQuery = z.object({
  from: day.optional(),
  to: day.optional(),
  store_id: z.string().uuid().optional(),
});

export const PosUsageReportResponse = z
  .object({
    range: z.object({ from: z.string(), to: z.string() }),
    totals: z.object({ page_views: z.number(), feature_uses: z.number(), active_stores: z.number(), active_days: z.number() }),
    pages: z.array(z.object({ key: z.string(), count: z.number(), stores: z.number() })),
    features: z.array(z.object({ key: z.string(), count: z.number(), stores: z.number() })),
    daily: z.array(z.object({ day: z.string(), page_views: z.number(), feature_uses: z.number(), active_stores: z.number() })),
    stores: z.array(
      z.object({ store_id: z.string(), name: z.string(), page_views: z.number(), feature_uses: z.number(), last_day: z.string().nullable() })
    ),
    operations: z.array(z.object({ kind: z.string(), count: z.number(), stores: z.number() })),
  })
  .openapi("PosUsageReport");
