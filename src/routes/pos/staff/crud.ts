import { hashPin } from "../../../lib/pin";
import { forgetPosSession } from "../../../lib/pos-auth";
import { checkStaffWrite, cleanTitle, isMissingColumn, parsePermissions, storedPermissions } from "../../../lib/pos-permissions";
import { supabaseAdmin } from "../../../lib/supabase";
import { getPos, requirePosRole } from "../../../middleware/pos-auth";
import { bearer, createRoute, ErrorSchema, errorResponses, IdParam, json, OkSchema, router } from "../../../openapi";
import {
  createPosStaffSchema,
  PosStaffListResponse,
  PosStaffResponse,
  updatePosStaffSchema,
} from "../../../validators/pos-auth";
import { STAFF_COLUMNS, STAFF_COLUMNS_NEW } from "./shared";

const app = router();

/** A pos_staff row on the wire: the stored overrides + title (null before the migration / when unset). */
const shape = (row: any) => ({ ...row, title: cleanTitle(row?.title), permissions: storedPermissions(row?.permissions) });
const notReady = { error: "Staff permissions are not available yet, try again shortly", code: "not_ready" } as const;
const denied = (v: { code: "owner_only" } | { code: "pos_role_denied"; permission?: string }) =>
  v.code === "owner_only"
    ? { error: "Only the store owner can change a staff member's title or permissions", code: "owner_only" as const }
    : { error: "You cannot give a staff member more access than you have", code: "pos_role_denied" as const, permission: (v as any).permission as string };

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
  const load = (cols: string) => supabaseAdmin.from("pos_staff").select(cols).eq("store_id", getPos(c).storeId).order("created_at");
  let res: { data: any; error: any } = await load(STAFF_COLUMNS_NEW);
  if (isMissingColumn(res.error)) res = await load(STAFF_COLUMNS); // before 20261214120000_pos_staff_permissions.sql
  if (res.error) return c.json({ error: res.error.message }, 403);
  return c.json({ staff: ((res.data ?? []) as any[]).map(shape) }, 200);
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
  responses: { 201: json(PosStaffResponse), 400: errorResponses[400], 401: errorResponses[401], 403: errorResponses[403], 503: json(ErrorSchema, "code not_ready: the permissions migration is not applied yet") },
});
app.openapi(createStaffRoute, async (c) => {
  const body = c.req.valid("json");
  const actor = getPos(c).staff;
  const sends = "title" in body || "permissions" in body;
  const parsed = parsePermissions(body.permissions);
  const verdict = checkStaffWrite(actor, { sendsOwnerFields: sends, after: { role: body.role, permissions: parsed.ok ? parsed.value : null } });
  if (!verdict.ok) return c.json(denied(verdict), 403);
  if (!parsed.ok) return c.json({ error: parsed.error, code: parsed.code }, 400);
  const extra = sends ? { ...("title" in body ? { title: cleanTitle(body.title) } : {}), ...("permissions" in body ? { permissions: parsed.value } : {}) } : {};
  const insert = async (cols: string) =>
    supabaseAdmin
      .from("pos_staff")
      .insert({ store_id: getPos(c).storeId, name: body.name, role: body.role, pin_hash: await hashPin(body.pin), created_by: c.get("userId"), ...extra })
      .select(cols)
      .single();
  let res: { data: any; error: any } = await insert(STAFF_COLUMNS_NEW);
  if (isMissingColumn(res.error)) {
    if (sends) return c.json(notReady, 503);
    res = await insert(STAFF_COLUMNS);
  }
  if (res.error || !res.data) return c.json({ error: res.error?.message ?? "Could not create the staff member" }, 400);
  return c.json({ staff: shape(res.data) as any }, 201);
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
    503: json(ErrorSchema, "code not_ready: the permissions migration is not applied yet"),
  },
});
app.openapi(updateRoute, async (c) => {
  const { id } = c.req.valid("param");
  const { pin, title, permissions, ...rest } = c.req.valid("json");
  const actor = getPos(c).staff;
  const storeId = getPos(c).storeId;
  const sendsTitle = title !== undefined;
  const sendsPerms = permissions !== undefined;
  const parsed = parsePermissions(permissions);
  if (actor && (sendsTitle || sendsPerms)) return c.json(denied({ code: "owner_only" }), 403);
  if (actor) {
    // A non-owner may only touch staff whose access they hold themselves, before and after the change.
    const read = (cols: string) => supabaseAdmin.from("pos_staff").select(cols).eq("id", id).eq("store_id", storeId).maybeSingle();
    let cur: { data: any; error: any } = await read("id, role, permissions");
    if (isMissingColumn(cur.error)) cur = await read("id, role");
    if (!cur.data) return c.json({ error: "Staff member not found" }, 404);
    const before = { role: cur.data.role, permissions: storedPermissions(cur.data.permissions) };
    const verdict = checkStaffWrite(actor, { sendsOwnerFields: false, before, after: { role: rest.role ?? before.role, permissions: before.permissions } });
    if (!verdict.ok) return c.json(denied(verdict), 403);
  }
  if (!parsed.ok) return c.json({ error: parsed.error, code: parsed.code }, 400);
  const patch: Record<string, unknown> = { ...rest };
  if (sendsTitle) patch.title = cleanTitle(title);
  if (sendsPerms) patch.permissions = parsed.value;
  if (pin) Object.assign(patch, { pin_hash: await hashPin(pin), pin_failed_attempts: 0, pin_locked_until: null });
  if (Object.keys(patch).length === 0) return c.json({ error: "Nothing to update" }, 400);
  const run = (cols: string) => supabaseAdmin.from("pos_staff").update(patch).eq("id", id).eq("store_id", storeId).select(cols).maybeSingle();
  let res: { data: any; error: any } = await run(STAFF_COLUMNS_NEW);
  if (isMissingColumn(res.error)) {
    if (sendsTitle || sendsPerms) return c.json(notReady, 503);
    res = await run(STAFF_COLUMNS);
  }
  if (res.error) return c.json({ error: res.error.message }, 400);
  if (!res.data) return c.json({ error: "Staff member not found" }, 404);
  // Deactivating, re-roling or re-PINning ends the sessions unlocked as them; new permissions apply at once.
  if (rest.is_active === false || rest.role || pin) await revokeStaffSessions(id);
  else if (sendsTitle || sendsPerms) forgetPosSession();
  return c.json({ staff: shape(res.data) as any }, 200);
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
  const read = (cols: string) => supabaseAdmin.from("pos_staff").select(cols).eq("id", id).eq("store_id", storeId).maybeSingle();
  let cur: { data: any; error: any } = await read("id, role, permissions");
  if (isMissingColumn(cur.error)) cur = await read("id, role");
  const found = cur.data;
  if (!found) return c.json({ error: "Staff member not found" }, 404);
  const verdict = checkStaffWrite(getPos(c).staff, { sendsOwnerFields: false, before: { role: found.role, permissions: storedPermissions(found.permissions) } });
  if (!verdict.ok) return c.json(denied(verdict), 403);
  await revokeStaffSessions(id); // before the FK nulls pos_sessions.staff_id
  const { error } = await supabaseAdmin.from("pos_staff").delete().eq("id", id).eq("store_id", storeId);
  if (error) return c.json({ error: error.message }, 404);
  return c.json({ success: true }, 200);
});

export default app;
