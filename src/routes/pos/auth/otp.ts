import { sendPhoneOtp, verifyPhoneOtp } from "../../../lib/phone-otp";
import { createPosSession, verifyPickToken } from "../../../lib/pos-auth";
import { createRoute, ErrorSchema, errorResponses, json, router } from "../../../openapi";
import {
  PosMessage,
  posSelectStoreSchema,
  posSendOtpSchema,
  PosTokens,
  PosVerifyOtpResponse,
  posVerifyOtpSchema,
} from "../../../validators/pos-auth";
import { checkSignIn, signInOutcome, unavailable, userById } from "./shared";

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
// The Blink phone + OTP. A merchant (any account holding the merchant role, even
// while its active app role is customer) with one active store -> tokens at once;
// several stores -> a 5-min pick_token for select-store; anyone else (no account,
// not a merchant, no store, nothing active yet) -> needs_onboarding + onboarding_token.
const verifyRoute = createRoute({
  method: "post",
  path: "/verify-otp",
  operationId: "posVerifyOtp",
  tags: ["pos"],
  request: { body: { ...json(posVerifyOtpSchema), required: true } },
  responses: {
    200: json(PosVerifyOtpResponse),
    400: errorResponses[400],
    429: errorResponses[429],
    503: json(ErrorSchema, "Service unavailable (or pos_not_configured)"),
  },
});
app.openapi(verifyRoute, async (c) => {
  const { phone, token } = c.req.valid("json");
  const verified = await verifyPhoneOtp(phone, token);
  if (!verified.ok) return c.json({ error: verified.error }, verified.status);

  const outcome = await signInOutcome(verified.user, c.req.header("user-agent"));
  if (outcome === "error") return unavailable(c);
  return c.json(outcome, 200);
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
