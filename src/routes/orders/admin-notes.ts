import { supabaseAdmin } from "../../lib/supabase";
import { bearer, createRoute, errorResponses, json, router } from "../../openapi";
import { staffNoteSchema, staffOkResponse, StaffOrderParam } from "../../validators/order-staff";
import { opsStaff, staffError } from "./admin-shared";

const app = router();

// ─── Staff: an internal note on an order ─────────────────────────────
// Appears on the staff timeline only; nobody else sees it. Unlike the other
// actions this write IS the action: a missing table (migration not applied)
// answers 503 migration_pending.
const route = createRoute({
  method: "post",
  path: "/admin/{id}/notes",
  operationId: "adminAddOrderNote",
  tags: ["admin-orders"],
  security: bearer,
  middleware: [opsStaff] as const,
  request: { params: StaffOrderParam, body: { ...json(staffNoteSchema), required: true } },
  responses: {
    200: json(staffOkResponse),
    400: errorResponses[400],
    401: errorResponses[401],
    403: errorResponses[403],
    404: errorResponses[404],
    503: staffError("migration_pending: the migration isn't applied yet"),
  },
});

app.openapi(route, async (c) => {
  const user = c.get("user");
  const { id } = c.req.valid("param");
  const { text } = c.req.valid("json");

  const { data: order } = await supabaseAdmin.from("orders").select("id").eq("id", id).maybeSingle();
  if (!order) return c.json({ error: "Order not found" }, 404);

  const { error } = await supabaseAdmin
    .from("order_staff_actions")
    .insert({ order_id: id, actor_id: user.id, action: "note", reason: text, details: {} });
  if (error) {
    const pending = error.code === "42P01" || error.code === "PGRST205";
    return pending
      ? c.json({ error: "Order notes aren't available yet", code: "migration_pending" }, 503)
      : c.json({ error: error.message }, 400);
  }
  return c.json({ ok: true as const }, 200);
});

export default app;
