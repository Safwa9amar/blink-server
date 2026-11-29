import { hashPin } from "../../../lib/pin";
import { forgetPosSession } from "../../../lib/pos-auth";
import { supabaseAdmin } from "../../../lib/supabase";
import { getPos, requirePosRole } from "../../../middleware/pos-auth";
import { bearer, createRoute, errorResponses, IdParam, json, OkSchema, router } from "../../../openapi";
import {
  createPosStaffSchema,
  PosStaffListResponse,
  PosStaffResponse,
  updatePosStaffSchema,
} from "../../../validators/pos-auth";
import { STAFF_COLUMNS } from "./shared";

const app = router();

/** Sessions bound to a staff member die with it (a dead staff must never fall back to owner rights). */
async function revokeStaffSessions(staffId: string) {
  await supabaseAdmin.from("pos_sessions").update({ revoked_at: new Date().toISOString() }).eq("staff_id", staffId).is("revoked_at", null);
  forgetPosSession();
}

// ─── GET /pos/staff ──────────────────────────────────────────────────
const listRoute = createRoute({
  method: "get",
  path: "/",
  operationId: "posListStaff",
  tags: ["pos"],
  security: bearer,
  middleware: [requirePosRole("manager")] as const,
  responses: { 200: json(PosStaffListResponse), 401: errorResponses[401], 403: errorResponses[403] },
});
app.openapi(listRoute, async (c) => {
  const { data, error } = await supabaseAdmin
    .from("pos_staff")
    .select(STAFF_COLUMNS)
    .eq("store_id", getPos(c).storeId)
    .order("created_at");
  if (error) return c.json({ error: error.message }, 403);
  return c.json({ staff: (data ?? []) as any[] }, 200);
});

// ─── POST /pos/staff ─────────────────────────────────────────────────
const createStaffRoute = createRoute({
  method: "post",
  path: "/",
  operationId: "posCreateStaff",
  tags: ["pos"],
  security: bearer,
  middleware: [requirePosRole("manager")] as const,
  request: { body: { ...json(createPosStaffSchema), required: true } },
  responses: { 201: json(PosStaffResponse), 400: errorResponses[400], 401: errorResponses[401], 403: errorResponses[403] },
});
app.openapi(createStaffRoute, async (c) => {
  const body = c.req.valid("json");
  const { data, error } = await supabaseAdmin
    .from("pos_staff")
    .insert({
      store_id: getPos(c).storeId,
      name: body.name,
      role: body.role,
      pin_hash: await hashPin(body.pin),
      created_by: c.get("userId"),
    })
    .select(STAFF_COLUMNS)
    .single();
  if (error || !data) return c.json({ error: error?.message ?? "Could not create the staff member" }, 400);
  return c.json({ staff: data as any }, 201);
});

// ─── PATCH /pos/staff/{id} ───────────────────────────────────────────
const updateRoute = createRoute({
  method: "patch",
  path: "/{id}",
  operationId: "posUpdateStaff",
  tags: ["pos"],
  security: bearer,
  middleware: [requirePosRole("manager")] as const,
  request: { params: IdParam, body: { ...json(updatePosStaffSchema), required: true } },
  responses: {
    200: json(PosStaffResponse),
    400: errorResponses[400],
    401: errorResponses[401],
    403: errorResponses[403],
    404: errorResponses[404],
  },
});
app.openapi(updateRoute, async (c) => {
  const { id } = c.req.valid("param");
  const { pin, ...rest } = c.req.valid("json");
  const patch: Record<string, unknown> = { ...rest };
  if (pin) Object.assign(patch, { pin_hash: await hashPin(pin), pin_failed_attempts: 0, pin_locked_until: null });
  if (Object.keys(patch).length === 0) return c.json({ error: "Nothing to update" }, 400);
  const { data, error } = await supabaseAdmin
    .from("pos_staff")
    .update(patch)
    .eq("id", id)
    .eq("store_id", getPos(c).storeId)
    .select(STAFF_COLUMNS)
    .maybeSingle();
  if (error) return c.json({ error: error.message }, 400);
  if (!data) return c.json({ error: "Staff member not found" }, 404);
  // Deactivating, re-roling or re-PINning ends the sessions unlocked as them.
  if (rest.is_active === false || rest.role || pin) await revokeStaffSessions(id);
  return c.json({ staff: data as any }, 200);
});

// ─── DELETE /pos/staff/{id} ──────────────────────────────────────────
const deleteRoute = createRoute({
  method: "delete",
  path: "/{id}",
  operationId: "posDeleteStaff",
  tags: ["pos"],
  security: bearer,
  middleware: [requirePosRole("manager")] as const,
  request: { params: IdParam },
  responses: { 200: json(OkSchema), 401: errorResponses[401], 403: errorResponses[403], 404: errorResponses[404] },
});
app.openapi(deleteRoute, async (c) => {
  const { id } = c.req.valid("param");
  const storeId = getPos(c).storeId;
  const { data: found } = await supabaseAdmin.from("pos_staff").select("id").eq("id", id).eq("store_id", storeId).maybeSingle();
  if (!found) return c.json({ error: "Staff member not found" }, 404);
  await revokeStaffSessions(id); // before the FK nulls pos_sessions.staff_id
  const { error } = await supabaseAdmin.from("pos_staff").delete().eq("id", id).eq("store_id", storeId);
  if (error) return c.json({ error: error.message }, 404);
  return c.json({ success: true }, 200);
});

export default app;
