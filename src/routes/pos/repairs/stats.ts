// POS repair statistics (port of safwanPos src/app/repairs/stats/actions.ts).
import { computeRepairStats, type RepairStatsJob, type RepairStatsPayment } from "../../../lib/pos-repairs";
import { supabaseAdmin } from "../../../lib/supabase";
import { requirePosRole } from "../../../middleware/pos-auth";
import { bearer, createRoute, errorResponses, json, router } from "../../../openapi";
import { RepairStatsResponse, repairStatsQuery } from "../../../validators/pos-repairs";
import { fetchAll, who } from "./shared";

const app = router();

/** The widest period the page offers, so a crafted call can't scan forever. */
const MAX_RANGE_MS = 400 * 24 * 60 * 60 * 1000;

app.openapi(
  createRoute({
    method: "get",
    path: "/stats",
    operationId: "posRepairStats",
    tags: ["pos"],
    security: bearer,
    middleware: [requirePosRole("manager", "repair")] as const,
    request: { query: repairStatsQuery },
    responses: { 200: json(RepairStatsResponse), 400: errorResponses[400], 401: errorResponses[401], 403: errorResponses[403] },
  }),
  async (c) => {
    const { storeId } = who(c);
    const q = c.req.valid("query");
    const from = new Date(q.from);
    const to = new Date(q.to);
    if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime()) || from > to || to.getTime() - from.getTime() > MAX_RANGE_MS) {
      return c.json({ error: "Invalid date range." }, 400);
    }
    const f = from.toISOString();
    const t = to.toISOString();
    const [jobRows, payRows] = await Promise.all([
      fetchAll((a, b) =>
        supabaseAdmin
          .from("pos_repair_jobs")
          .select(
            "id, status, device_model, warranty_of_id, created_at, ready_at, collected_at, labor_cost, discount, credit_amount, parts:pos_repair_parts(quantity, unit_cost, unit_price), payments:pos_repair_payments(kind, amount)"
          )
          .eq("store_id", storeId)
          // Opened in the period, collected in it, or still open right now.
          .or(
            `and(created_at.gte."${f}",created_at.lte."${t}"),and(collected_at.gte."${f}",collected_at.lte."${t}"),status.not.in.(COLLECTED,CANCELLED)`
          )
          .order("id")
          .range(a, b)
      ),
      fetchAll((a, b) =>
        supabaseAdmin
          .from("pos_repair_payments")
          .select("id, kind, amount, method, created_at")
          .eq("store_id", storeId)
          .gte("created_at", f)
          .lte("created_at", t)
          .order("id")
          .range(a, b)
      ),
    ]);
    const jobs: RepairStatsJob[] = jobRows.map((j: any) => ({
      status: j.status,
      deviceModel: j.device_model,
      warrantyOfId: j.warranty_of_id,
      createdAt: new Date(j.created_at),
      readyAt: j.ready_at ? new Date(j.ready_at) : null,
      collectedAt: j.collected_at ? new Date(j.collected_at) : null,
      laborCost: Number(j.labor_cost),
      discount: Number(j.discount),
      creditAmount: Number(j.credit_amount),
      parts: (j.parts ?? []).map((p: any) => ({ quantity: Number(p.quantity), unitCost: Number(p.unit_cost), unitPrice: Number(p.unit_price) })),
      payments: (j.payments ?? []).map((p: any) => ({ kind: p.kind, amount: Number(p.amount) })),
    }));
    const payments: RepairStatsPayment[] = payRows.map((p: any) => ({
      kind: p.kind,
      amount: Number(p.amount),
      method: p.method,
      createdAt: new Date(p.created_at),
    }));
    const s = computeRepairStats(jobs, payments, { from, to }, new Date(), q.tz_offset_minutes);
    return c.json(
      {
        received: s.received,
        collected: s.collected,
        cancelled: s.cancelled,
        warranty_returns: s.warrantyReturns,
        revenue: s.revenue,
        parts_cost: s.partsCost,
        profit: s.profit,
        average_ticket: s.averageTicket,
        cash_taken: s.cashTaken,
        card_taken: s.cardTaken,
        credit_given: s.creditGiven,
        median_turnaround_days: s.medianTurnaroundDays,
        series: s.series,
        series_unit: s.seriesUnit,
        top_devices: s.topDevices,
        open_by_status: s.openByStatus,
        open_count: s.openCount,
        open_balance_due: s.openBalanceDue,
        stale_pickups: s.stalePickups,
        oldest_open_days: s.oldestOpenDays,
      },
      200
    );
  }
);

export default app;
