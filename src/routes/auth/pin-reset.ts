import { sendPhoneOtp, verifyPhoneOtp } from "../../lib/phone-otp";
import { PIN_RESET_WINDOW_MS } from "../../lib/pin";
import { supabaseAdmin } from "../../lib/supabase";
import { auth } from "../../middleware/auth";
import { bearer, createRoute, errorResponses, json, router } from "../../openapi";
import { MessageResponse, pinResetVerifySchema } from "../../validators/auth";
import { e164 } from "./shared";

const app = router();

// ─── Forgot PIN: re-verify the account by SMS ────────────────────────
// Texts a one-time code to the number saved on the signed-in account. The
// code, once verified, lets POST /auth/pin/setup replace the PIN once, within
// PIN_RESET_WINDOW_MS. It uses the same phone OTP as login (Supabase Auth).
const sendRoute = createRoute({
  method: "post",
  path: "/pin/reset/send",
  operationId: "sendPinResetOtp",
  tags: ["auth"],
  security: bearer,
  middleware: [auth] as const,
  responses: {
    200: json(MessageResponse),
    400: errorResponses[400],
    401: errorResponses[401],
    429: errorResponses[429],
  },
});

app.openapi(sendRoute, async (c) => {
  const user = c.get("user");
  if (!user.phone_number) {
    return c.json({ error: "No phone number on this account" }, 400);
  }
  const sent = await sendPhoneOtp(e164(user.phone_number));
  if (!sent.ok) return c.json({ error: sent.error }, sent.status);
  return c.json({ message: "OTP sent successfully" }, 200);
});

const verifyRoute = createRoute({
  method: "post",
  path: "/pin/reset/verify",
  operationId: "verifyPinResetOtp",
  tags: ["auth"],
  security: bearer,
  middleware: [auth] as const,
  request: { body: { ...json(pinResetVerifySchema), required: true } },
  responses: {
    200: json(MessageResponse),
    400: errorResponses[400],
    401: errorResponses[401],
    429: errorResponses[429],
  },
});

app.openapi(verifyRoute, async (c) => {
  const user = c.get("user");
  const { otp } = c.req.valid("json");
  if (!user.phone_number) {
    return c.json({ error: "No phone number on this account" }, 400);
  }

  const verified = await verifyPhoneOtp(e164(user.phone_number), otp);
  if (!verified.ok) return c.json({ error: verified.error }, verified.status);
  // The code must have opened THIS account's own login (a Google/Apple account
  // whose number was never verified opens an empty phone-only login instead).
  if (verified.user.id !== user.id) {
    return c.json({ error: "This number is not verified on your account" }, 400);
  }

  const until = new Date(Date.now() + PIN_RESET_WINDOW_MS).toISOString();
  const { error } = await supabaseAdmin
    .from("users")
    .update({ pin_reset_verified_until: until })
    .eq("id", user.id);
  if (error) return c.json({ error: error.message }, 400);

  return c.json({ message: "Phone number verified" }, 200);
});

export default app;
