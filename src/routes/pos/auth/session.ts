import {
  consumeHandoffCode,
  refreshPosSession,
  revokePosSession,
  rotatePosSession,
} from "../../../lib/pos-auth";
import { getPos } from "../../../middleware/pos-auth";
import { bearer, createRoute, ErrorSchema, errorResponses, json, OkSchema, router } from "../../../openapi";
import { posHandoffSchema, posRefreshSchema, posSwitchStoreSchema, PosTokens } from "../../../validators/pos-auth";
import { createPosSession } from "../../../lib/pos-auth";
import { checkSignIn, unavailable, userById } from "./shared";

const app = router();
const notConfigured = json(ErrorSchema, "Service unavailable (or pos_not_configured)");

// ─── POST /pos/auth/handoff — code from the app -> tokens ────────────
const handoffRoute = createRoute({
  method: "post",
  path: "/handoff",
  operationId: "posHandoff",
  tags: ["pos"],
  request: { body: { ...json(posHandoffSchema), required: true } },
  responses: {
    200: json(PosTokens),
    401: json(ErrorSchema, "Code unknown, already used or expired (60 s)"),
    403: errorResponses[403],
    503: notConfigured,
  },
});
app.openapi(handoffRoute, async (c) => {
  const { code } = c.req.valid("json");
  const grant = await consumeHandoffCode(code);
  if (!grant) return c.json({ error: "This link has expired, open Blink POS from the app again", code: "handoff_invalid" }, 401);
  const user = await userById(grant.userId);
  if (user === "error") return unavailable(c);
  if (!user) return c.json({ error: "Invalid handoff", code: "handoff_invalid" }, 401);
  const gate = await checkSignIn(user, grant.storeId);
  if (!gate.ok) return c.json(gate.body, 403);
  const tokens = await createPosSession(user.id, grant.storeId, c.req.header("user-agent"));
  if (!tokens) return unavailable(c);
  return c.json(tokens, 200);
});

// ─── POST /pos/auth/refresh ──────────────────────────────────────────
const refreshRoute = createRoute({
  method: "post",
  path: "/refresh",
  operationId: "posRefresh",
  tags: ["pos"],
  request: { body: { ...json(posRefreshSchema), required: true } },
  responses: { 200: json(PosTokens), 401: errorResponses[401], 503: notConfigured },
});
app.openapi(refreshRoute, async (c) => {
  const { refresh_token } = c.req.valid("json");
  const tokens = await refreshPosSession(refresh_token);
  if (!tokens) return c.json({ error: "Session expired, sign in again", code: "session_ended" }, 401);
  return c.json(tokens, 200);
});

// ─── POST /pos/auth/logout (bearer) ──────────────────────────────────
const logoutRoute = createRoute({
  method: "post",
  path: "/logout",
  operationId: "posLogout",
  tags: ["pos"],
  security: bearer,
  responses: { 200: json(OkSchema), 401: errorResponses[401] },
});
app.openapi(logoutRoute, async (c) => {
  await revokePosSession(getPos(c).sessionId);
  return c.json({ success: true }, 200);
});

// ─── POST /pos/auth/switch-store (bearer, owner only) ────────────────
const switchRoute = createRoute({
  method: "post",
  path: "/switch-store",
  operationId: "posSwitchStore",
  tags: ["pos"],
  security: bearer,
  request: { body: { ...json(posSwitchStoreSchema), required: true } },
  responses: {
    200: json(PosTokens),
    401: errorResponses[401],
    403: errorResponses[403],
    404: errorResponses[404],
    503: notConfigured,
  },
});
app.openapi(switchRoute, async (c) => {
  const pos = getPos(c);
  // Staff belong to one store; a cashier must not hop to another store as its owner.
  if (pos.staff) return c.json({ error: "Lock the till as the owner first", code: "pos_role_denied" }, 403);
  const { store_id } = c.req.valid("json");
  const gate = await checkSignIn(c.get("user"), store_id);
  if (!gate.ok) return gate.status === 404 ? c.json(gate.body, 404) : c.json(gate.body, 403);
  const tokens = await rotatePosSession(pos.sessionId, { store_id, staff_id: null });
  if (!tokens) return c.json({ error: "Session expired, sign in again", code: "session_ended" }, 401);
  return c.json(tokens, 200);
});

export default app;
