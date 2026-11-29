import { sendPhoneOtp, verifyPhoneOtp } from "../../../lib/phone-otp";
import { createPosSession, listPosStores, holdsMerchant, signPickToken, verifyPickToken } from "../../../lib/pos-auth";
import { createRoute, ErrorSchema, errorResponses, json, router } from "../../../openapi";
import {
  PosMessage,
  posSelectStoreSchema,
  posSendOtpSchema,
  PosTokens,
  PosVerifyOtpResponse,
  posVerifyOtpSchema,
} from "../../../validators/pos-auth";
import { checkSignIn, unavailable, userById } from "./shared";

const app = router();

// ─── POST /pos/auth/send-otp ─────────────────────────────────────────
const sendRoute = createRoute({
  method: "post",
  path: "/send-otp",
  operationId: "posSendOtp",
  tags: ["pos"],
  request: { body: { ...json(posSendOtpSchema), required: true } },
  responses: { 200: json(PosMessage), 400: errorResponses[400], 429: errorResponses[429] },
});
app.openapi(sendRoute, async (c) => {
  const { phone } = c.req.valid("json");
  const sent = await sendPhoneOtp(phone);
  if (!sent.ok) return c.json({ error: sent.error }, sent.status);
  return c.json({ message: "OTP sent successfully" }, 200);
});

// ─── POST /pos/auth/verify-otp ───────────────────────────────────────
// The Blink phone + OTP of a MERCHANT (any account holding the merchant role,
// even while its active app role is customer) who owns ≥ 1 store. One active
// store -> tokens at once; several -> a 5-min pick_token for select-store.
const verifyRoute = createRoute({
  method: "post",
  path: "/verify-otp",
  operationId: "posVerifyOtp",
  tags: ["pos"],
  request: { body: { ...json(posVerifyOtpSchema), required: true } },
  responses: {
    200: json(PosVerifyOtpResponse),
    400: errorResponses[400],
    403: json(ErrorSchema, "not_merchant / no_store / store_not_active"),
    429: errorResponses[429],
    503: json(ErrorSchema, "Service unavailable (or pos_not_configured)"),
  },
});
app.openapi(verifyRoute, async (c) => {
  const { phone, token } = c.req.valid("json");
  const verified = await verifyPhoneOtp(phone, token);
  if (!verified.ok) return c.json({ error: verified.error }, verified.status);

  const user = await userById(verified.user.id);
  if (user === "error") return unavailable(c);
  if (!user || !holdsMerchant(user)) {
    return c.json({ error: "This account is not a merchant", code: "not_merchant" }, 403);
  }
  const stores = await listPosStores(user.id);
  if (stores.length === 0) return c.json({ error: "You have no store yet", code: "no_store" }, 403);

  if (stores.length > 1) {
    return c.json({ needs_store: true, pick_token: signPickToken(user.id), stores }, 200);
  }
  const gate = await checkSignIn(user, stores[0].id);
  if (!gate.ok) return c.json(gate.body, gate.status === 404 ? 403 : gate.status);
  const tokens = await createPosSession(user.id, stores[0].id, c.req.header("user-agent"));
  if (!tokens) return unavailable(c);
  return c.json({ needs_store: false, tokens }, 200);
});

// ─── POST /pos/auth/select-store ─────────────────────────────────────
const selectRoute = createRoute({
  method: "post",
  path: "/select-store",
  operationId: "posSelectStore",
  tags: ["pos"],
  request: { body: { ...json(posSelectStoreSchema), required: true } },
  responses: {
    200: json(PosTokens),
    401: errorResponses[401],
    403: errorResponses[403],
    404: errorResponses[404],
    503: json(ErrorSchema, "Service unavailable (or pos_not_configured)"),
  },
});
app.openapi(selectRoute, async (c) => {
  const { pick_token, store_id } = c.req.valid("json");
  const pick = verifyPickToken(pick_token);
  if (!pick) return c.json({ error: "Sign-in expired, start again", code: "pick_expired" }, 401);
  const user = await userById(pick.sub);
  if (user === "error") return unavailable(c);
  if (!user) return c.json({ error: "User not found" }, 404);
  const gate = await checkSignIn(user, store_id);
  if (!gate.ok) return gate.status === 404 ? c.json(gate.body, 404) : c.json(gate.body, 403);
  const tokens = await createPosSession(user.id, store_id, c.req.header("user-agent"));
  if (!tokens) return unavailable(c);
  return c.json(tokens, 200);
});

export default app;
