// GET /admin/pos-usage — how the POS is used (dashboard "POS usage"). Tagged admin-* so orval skips it.
// Same staff roles as the dashboard's /pos-usage page (commerce_admin; super_admin always passes).
import { isUsageMissing, resolveRange, toUsageReport } from "../../lib/pos-usage";
import { supabaseAdmin } from "../../lib/supabase";
import { auth } from "../../middleware/auth";
import { requireStaffRole } from "../../middleware/staff-roles";
import { bearer, createRoute, errorResponses, json, router } from "../../openapi";
import { PosUsageReportResponse, posUsageReportQuery } from "../../validators/pos-usage";

const app = router();
app.use("/*", auth);

app.openapi(
  createRoute({
    method: "get",
    path: "/pos-usage",
    operationId: "getPosUsageAdmin",
    tags: ["admin-pos"],
    security: bearer,
    middleware: [requireStaffRole("commerce_admin")] as const,
    request: { query: posUsageReportQuery },
    responses: { 200: json(PosUsageReportResponse), 400: errorResponses[400], 401: errorResponses[401], 403: errorResponses[403] },
  }),
  async (c) => {
    const q = c.req.valid("query");
    const today = new Date().toISOString().slice(0, 10);
    const range = resolveRange(q.from, q.to, today);
    if (!range) return c.json({ error: "Invalid date range" }, 400);
    const { data, error } = await supabaseAdmin.rpc("pos_usage_report", {
      p_from: range.from,
      p_to: range.to,
      p_store_id: q.store_id ?? null,
    });
    if (error) {
      if (isUsageMissing(error)) return c.json(toUsageReport(null, range), 200);
      throw new Error(`[pos-usage] report failed: ${error.message}`);
    }
    return c.json(toUsageReport(data, range), 200);
  }
);

export default app;
