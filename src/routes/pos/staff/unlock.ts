import { checkPin, hashPin, lockRemainingSeconds, pinFailureBody, verifyPin } from "../../../lib/pin";
import { cleanTitle, isMissingColumn } from "../../../lib/pos-permissions";
import { isMissingOwnerPinTable } from "../../../lib/pos-sync-pull";
import { rotatePosSession } from "../../../lib/pos-auth";
import { supabaseAdmin } from "../../../lib/supabase";
import { getPos, requirePosRole } from "../../../middleware/pos-auth";
import { bearer, createRoute, ErrorSchema, errorResponses, json, router } from "../../../openapi";
import { posLockSchema, PosOwnerPinResponse, posSetOwnerPinSchema, PosStaffPickResponse, posUnlockSchema, PosTokens } from "../../../validators/pos-auth";
import { checkStaffPin } from "./shared";

const app = router();
const PinError = json(ErrorSchema, "Wrong PIN (attempts_left) or code pin_locked (retry_after)");

// ─── GET /pos/staff/pick — who can unlock the till (lock screen) ─────
const pickRoute = createRoute({
  method: "get",
  path: "/pick",
  operationId: "posStaffPick",
  tags: ["pos"],
  security: bearer,
  responses: { 200: json(PosStaffPickResponse), 401: errorResponses[401] },
});
app.openapi(pickRoute, async (c) => {
  const load = (cols: string) => supabaseAdmin.from("pos_staff").select(cols).eq("store_id", getPos(c).storeId).eq("is_active", true).order("name");
  let res: { data: any; error: any } = await load("id, name, role, title");
  if (isMissingColumn(res.error)) res = await load("id, name, role"); // before 20261214120000_pos_staff_permissions.sql
  return c.json({ staff: ((res.data ?? []) as any[]).map((s) => ({ id: s.id, name: s.name, role: s.role, title: cleanTitle(s.title) })) }, 200);
});

// ─── POST /pos/staff/unlock — a staff member's PIN -> staff tokens ───
const unlockRoute = createRoute({
  method: "post",
  path: "/unlock",
  operationId: "posStaffUnlock",
  tags: ["pos"],
  security: bearer,
  request: { body: { ...json(posUnlockSchema), required: true } },
  responses: { 200: json(PosTokens), 401: errorResponses[401], 403: PinError, 404: errorResponses[404] },
});
app.openapi(unlockRoute, async (c) => {
  const pos = getPos(c);
  const { staff_id, pin } = c.req.valid("json");
  const { data } = await supabaseAdmin
    .from("pos_staff")
    .select("id, pin_hash, pin_failed_attempts, pin_locked_until")
    .eq("id", staff_id)
    .eq("store_id", pos.storeId)
    .eq("is_active", true)
    .maybeSingle();
  if (!data) return c.json({ error: "Staff member not found" }, 404);
  const result = await checkStaffPin(data as any, pin);
  if (!result.ok) {
    return result.reason === "locked"
      ? c.json({ error: "PIN locked, try again later", code: "pin_locked", retry_after: result.retry_after }, 403)
      : c.json({ error: "Invalid PIN", attempts_left: result.attempts_left } as any, 403);
  }
  const tokens = await rotatePosSession(pos.sessionId, { staff_id, locked_at: null });
  if (!tokens) return c.json({ error: "Session expired, sign in again", code: "session_ended" }, 401);
  return c.json(tokens, 200);
});

// ─── POST /pos/staff/lock — back to the owner; needs the OWNER's PIN ─
const lockRoute = createRoute({
  method: "post",
  path: "/lock",
  operationId: "posStaffLock",
  tags: ["pos"],
  security: bearer,
  request: { body: { ...json(posLockSchema), required: true } },
  responses: { 200: json(PosTokens), 400: errorResponses[400], 401: errorResponses[401], 403: PinError },
});
app.openapi(lockRoute, async (c) => {
  const pos = getPos(c);
  const { pin } = c.req.valid("json");
  // The owner's till PIN (what the till also checks offline) works too, unless the account PIN is locked out: it must not bypass that.
  const user = c.get("user");
  const { data: acct } = await supabaseAdmin.from("users").select("pin_locked_until").eq("id", user.id).maybeSingle();
  if (lockRemainingSeconds(acct?.pin_locked_until) === 0) {
    const till = await supabaseAdmin.from("pos_owner_pins").select("pin_hash").eq("store_id", pos.storeId).maybeSingle();
    if (till.data?.pin_hash && (await verifyPin(pin, till.data.pin_hash))) {
      const tokens = await rotatePosSession(pos.sessionId, { staff_id: null, locked_at: null });
      if (!tokens) return c.json({ error: "Session expired, sign in again", code: "session_ended" }, 401);
      return c.json(tokens, 200);
    }
  }
  // The Blink account PIN (users.pin_hash) with its own lockout — a cashier cannot elevate.
  const result = await checkPin(c.get("user"), pin);
  if (!result.ok) {
    const f = pinFailureBody(result);
    return f.status === 403 ? c.json(f.body, 403) : c.json(f.body, 400);
  }
  const tokens = await rotatePosSession(pos.sessionId, { staff_id: null, locked_at: null });
  if (!tokens) return c.json({ error: "Session expired, sign in again", code: "session_ended" }, 401);
  return c.json(tokens, 200);
});

// ─── PUT /pos/staff/owner-pin — the owner's till-only PIN (works offline) ─
const ownerPinRoute = createRoute({
  method: "put",
  path: "/owner-pin",
  operationId: "posStaffSetOwnerPin",
  tags: ["pos"],
  security: bearer,
  middleware: [requirePosRole()] as const, // owner only: no staff role is listed
  request: { body: { ...json(posSetOwnerPinSchema), required: true } },
  responses: {
    200: json(PosOwnerPinResponse),
    400: json(ErrorSchema, "Account PIN not set up, or code same_as_account_pin"),
    401: errorResponses[401],
    403: PinError,
    503: json(ErrorSchema, "code not_ready: the owner-pin migration is not applied yet"),
  },
});
app.openapi(ownerPinRoute, async (c) => {
  const pos = getPos(c);
  const { pin, account_pin } = c.req.valid("json");
  const result = await checkPin(c.get("user"), account_pin);
  if (!result.ok) {
    const f = pinFailureBody(result);
    return f.status === 403 ? c.json(f.body, 403) : c.json(f.body, 400);
  }
  if (pin === null) {
    const { error } = await supabaseAdmin.from("pos_owner_pins").delete().eq("store_id", pos.storeId);
    if (error && !isMissingOwnerPinTable(error)) return c.json({ error: error.message }, 400);
    return c.json({ has_owner_pin: false }, 200);
  }
  if (pin === account_pin) return c.json({ error: "The till PIN must differ from your Blink account PIN", code: "same_as_account_pin" }, 400);
  const { error } = await supabaseAdmin.from("pos_owner_pins").upsert({ store_id: pos.storeId, pin_hash: await hashPin(pin) }, { onConflict: "store_id" });
  if (error) {
    if (isMissingOwnerPinTable(error)) return c.json({ error: "Owner till PIN is not available yet, try again shortly", code: "not_ready" }, 503);
    return c.json({ error: error.message }, 400);
  }
  return c.json({ has_owner_pin: true }, 200);
});

// ─── POST /pos/staff/lock-screen — put the till on the PIN screen ────
// Drops any unlocked staff member and locks the session server-side: until a
// staff PIN (/unlock) or the owner's PIN (/lock), every other POS endpoint
// answers 423 till_locked (middleware/pos-auth.ts), so clearing the browser's
// lock cookie gets nobody past the lock screen.
const lockScreenRoute = createRoute({
  method: "post",
  path: "/lock-screen",
  operationId: "posStaffLockScreen",
  tags: ["pos"],
  security: bearer,
  responses: { 200: json(PosTokens), 401: errorResponses[401] },
});
app.openapi(lockScreenRoute, async (c) => {
  const pos = getPos(c);
  const tokens = await rotatePosSession(pos.sessionId, { staff_id: null, locked_at: new Date().toISOString() });
  if (!tokens) return c.json({ error: "Session expired, sign in again", code: "session_ended" }, 401);
  return c.json(tokens, 200);
});

export default app;
