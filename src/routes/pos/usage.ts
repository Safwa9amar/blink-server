// POST /pos/usage — the till's usage counters (which pages / features are used). Any unlocked staff, also while locked.
// Counts only; a table that doesn't exist yet (migration not applied) answers { accepted: 0 }.
import { bodyLimit } from "hono/body-limit";
import { isUsageMissing, keepRecent } from "../../lib/pos-usage";
import { supabaseAdmin } from "../../lib/supabase";
import { getPos } from "../../middleware/pos-auth";
import { bearer, createRoute, errorResponses, json, router } from "../../openapi";
import { PosUsageResponse, posUsageBody } from "../../validators/pos-usage";

const app = router();

app.openapi(
  createRoute({
    method: "post",
    path: "/",
    operationId: "posUsage",
    tags: ["pos"],
    security: bearer,
    middleware: [
      bodyLimit({ maxSize: 200_000, onError: (c) => c.json({ error: "Too big", code: "too_large" }, 413) }),
    ] as const,
    request: { body: { ...json(posUsageBody), required: true } },
    responses: { 200: json(PosUsageResponse), 400: errorResponses[400], 401: errorResponses[401], 403: errorResponses[403] },
  }),
  async (c) => {
    const { storeId } = getPos(c);
    const events = keepRecent(c.req.valid("json").events);
    if (!events.length) return c.json({ accepted: 0 }, 200);
    const { data, error } = await supabaseAdmin.rpc("pos_usage_add", { p_store_id: storeId, p_events: events });
    if (error) {
      if (!isUsageMissing(error)) console.error("[pos usage]", error.message);
      return c.json({ accepted: 0 }, 200);
    }
    return c.json({ accepted: typeof data === "number" ? data : events.length }, 200);
  }
);

export default app;
