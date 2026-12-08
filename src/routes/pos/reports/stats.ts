import { parseRangeDate, safeTimeZone } from "../../../lib/pos-reports";
import { supabaseAdmin } from "../../../lib/supabase";
import { canSeeDayProfit } from "../../../lib/pos-permissions";
import { getPos, requirePosRole } from "../../../middleware/pos-auth";
import { bearer, createRoute, errorResponses, json, router } from "../../../openapi";
import { PosStats, PosTodayStats, posStatsQuery, posTodayQuery } from "../../../validators/pos-reports";

const app = router();

async function stats(storeId: string, from: Date | undefined, to: Date | undefined, tz: string) {
  const { data, error } = await supabaseAdmin.rpc("pos_stats", {
    p_store_id: storeId,
    p_from: from?.toISOString() ?? null,
    p_to: to?.toISOString() ?? null,
    p_tz: tz,
  });
  if (error) throw new Error(error.message);
  return data as any;
}

// ─── GET /pos/reports/stats ──────────────────────────────────────────
app.openapi(
  createRoute({
    method: "get",
    path: "/stats",
    operationId: "posStats",
    tags: ["pos"],
    security: bearer,
    middleware: [requirePosRole("manager", "repair")] as const,
    request: { query: posStatsQuery },
    responses: { 200: json(PosStats), 400: errorResponses[400], 401: errorResponses[401], 403: errorResponses[403] },
  }),
  async (c) => {
    const q = c.req.valid("query");
    try {
      return c.json(await stats(getPos(c).storeId, parseRangeDate(q.from), parseRangeDate(q.to), safeTimeZone(q.tz)), 200);
    } catch (e) {
      return c.json({ error: (e as Error).message }, 400);
    }
  }
);

// ─── GET /pos/reports/today — the home dashboard cards (every role) ──
app.openapi(
  createRoute({
    method: "get",
    path: "/today",
    operationId: "posTodayStats",
    tags: ["pos"],
    security: bearer,
    middleware: [requirePosRole("manager", "cashier", "repair")] as const,
    request: { query: posTodayQuery },
    responses: { 200: json(PosTodayStats), 400: errorResponses[400], 401: errorResponses[401], 403: errorResponses[403] },
  }),
  async (c) => {
    const { storeId, staff } = getPos(c);
    const tz = safeTimeZone(c.req.valid("query").tz);
    // The store-local calendar day, as instants.
    const day = new Intl.DateTimeFormat("en-CA", { timeZone: tz }).format(new Date());
    const offsetMs = (() => {
      const probe = new Date(`${day}T12:00:00Z`);
      const local = new Date(probe.toLocaleString("en-US", { timeZone: tz }));
      return local.getTime() - new Date(probe.toLocaleString("en-US", { timeZone: "UTC" })).getTime();
    })();
    const from = new Date(new Date(`${day}T00:00:00Z`).getTime() - offsetMs);
    const to = new Date(from.getTime() + 24 * 3600 * 1000 - 1);
    try {
      const s = await stats(storeId, from, to, tz);
      return c.json(
        {
          total_revenue: s.total_revenue,
          total_sales: s.total_sales,
          total_items_sold: s.total_items_sold,
          total_profit: canSeeDayProfit(staff) ? s.total_profit : null,
        },
        200
      );
    } catch (e) {
      return c.json({ error: (e as Error).message }, 400);
    }
  }
);

export default app;
