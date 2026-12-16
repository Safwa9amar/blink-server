import { INVALID_CODE, PIN_REQUIRED } from "../../lib/phone-change";
import { sendPhoneOtp, verifyPhoneOtp } from "../../lib/phone-otp";
import { checkPin, pinFailureBody } from "../../lib/pin";
import { PHONE_IN_USE, phoneSpellings } from "../../lib/roles";
import { supabaseAdmin } from "../../lib/supabase";
import { auth } from "../../middleware/auth";
import { bearer, createRoute, ErrorSchema, errorResponses, json, router } from "../../openapi";
import {
  AuthUserResponse,
  changePhoneSendSchema,
  changePhoneVerifySchema,
  ChangePhoneSendResponse,
  publicUser,
} from "../../validators/auth";
import { PinError } from "../../validators/transactions";

const app = router();

const IN_USE = { error: "This phone number is already used by another account", code: PHONE_IN_USE };
const UNAVAILABLE = { error: "Service temporarily unavailable, please retry" };

/** Is `phone` (E.164) another account's number, or any partner's business number? null: the lookup failed. */
async function isPhoneTaken(phone: string, exceptUserId: string): Promise<boolean | null> {
  const [accounts, business] = await Promise.all([
    supabaseAdmin
      .from("users")
      .select("id")
      .in("phone_number", phoneSpellings(phone))
      .neq("id", exceptUserId)
      .limit(1),
    supabaseAdmin.from("business_phones").select("user_id").eq("phone_number", phone).limit(1),
  ]);
  if (accounts.error || business.error) return null;
  return accounts.data.length > 0 || business.data.length > 0;
}

// ─── Change the account's phone number ───────────────────────────────
// Two steps: text a code to the NEW number, then send it back. The number then
// becomes both the profile number and the number that logs in. PATCH
// /auth/profile refuses a different number (phone_verification_required).
// An account with a Blink PIN also gives the PIN: a forgotten PIN is reset by a
// code to the account's number, so without it anyone holding a signed-in phone
// could move the number to theirs, reset the PIN and empty the wallet.
const sendRoute = createRoute({
  method: "post",
  path: "/phone/change/send",
  operationId: "sendPhoneChangeOtp",
  tags: ["auth"],
  security: bearer,
  middleware: [auth] as const,
  request: { body: { ...json(changePhoneSendSchema), required: true } },
  responses: {
    200: json(ChangePhoneSendResponse),
    400: errorResponses[400],
    401: errorResponses[401],
    409: json(ErrorSchema, "The number is another account's or a business number (code: phone_in_use)"),
    429: errorResponses[429],
    503: json(ErrorSchema, "Supabase unreachable — safe to retry"),
  },
});

app.openapi(sendRoute, async (c) => {
  const user = c.get("user");
  const { phone_number } = c.req.valid("json");

  const taken = await isPhoneTaken(phone_number, user.id);
  if (taken === null) return c.json(UNAVAILABLE, 503);
  if (taken) return c.json(IN_USE, 409);

  const sent = await sendPhoneOtp(phone_number);
  if (!sent.ok) return c.json({ error: sent.error }, sent.status);
  return c.json({ message: "OTP sent successfully", pin_required: !!user.pin_hash }, 200);
});

const verifyRoute = createRoute({
  method: "post",
  path: "/phone/change/verify",
  operationId: "verifyPhoneChange",
  tags: ["auth"],
  security: bearer,
  middleware: [auth] as const,
  request: { body: { ...json(changePhoneVerifySchema), required: true } },
  responses: {
    200: json(AuthUserResponse),
    400: json(ErrorSchema, "Wrong or expired code (code: invalid_code), or the PIN is missing (code: pin_required)"),
    401: errorResponses[401],
    403: json(PinError, "Wrong PIN, or pin_locked (with retry_after seconds) after 5 wrong tries"),
    409: json(ErrorSchema, "The number is another account's or a business number (code: phone_in_use)"),
    429: errorResponses[429],
    503: json(ErrorSchema, "Supabase unreachable — safe to retry"),
  },
});

app.openapi(verifyRoute, async (c) => {
  const user = c.get("user");
  const { phone_number, otp, pin } = c.req.valid("json");

  const taken = await isPhoneTaken(phone_number, user.id);
  if (taken === null) return c.json(UNAVAILABLE, 503);
  if (taken) return c.json(IN_USE, 409);

  // The PIN first: a wrong one must not burn the SMS code.
  if (user.pin_hash) {
    if (!pin) return c.json({ error: "Enter your Blink PIN", code: PIN_REQUIRED }, 400);
    const checked = await checkPin(user, pin);
    if (!checked.ok) {
      const failure = pinFailureBody(checked);
      return failure.status === 403 ? c.json(failure.body, 403) : c.json(failure.body, 400);
    }
  }

  const verified = await verifyPhoneOtp(phone_number, otp);
  if (!verified.ok) {
    return verified.status === 429
      ? c.json({ error: verified.error }, 429)
      : c.json({ error: verified.error, code: INVALID_CODE }, 400);
  }

  // The code opened the login that holds this number: ours already, or the
  // empty phone-only login it just created. Never remove a real account.
  const phoneLogin = verified.user;
  const ownLogin = phoneLogin.id === user.id;
  if (!ownLogin) {
    const { data: row, error } = await supabaseAdmin
      .from("users")
      .select("id")
      .eq("id", phoneLogin.id)
      .maybeSingle();
    if (error) return c.json(UNAVAILABLE, 503);
    if (row || phoneLogin.email) return c.json(IN_USE, 409);
  }

  // The profile first: its unique number settles a race with another account.
  const { data: updated, error: updateError } = await supabaseAdmin
    .from("users")
    .update({ phone_number })
    .eq("id", user.id)
    .select()
    .single();
  if (updateError) {
    if (updateError.code === "23505") return c.json(IN_USE, 409);
    return c.json(UNAVAILABLE, 503);
  }

  if (!ownLogin) {
    // auth.users allows one login per phone: free the number, then attach it.
    const { error: deleteError } = await supabaseAdmin.auth.admin.deleteUser(phoneLogin.id);
    const { error: loginError } = deleteError
      ? { error: deleteError }
      : await supabaseAdmin.auth.admin.updateUserById(user.id, { phone: phone_number, phone_confirm: true });
    if (loginError) {
      // Profile and login must not disagree: put the old number back.
      console.error("[auth/phone/change] moving the login failed:", loginError.message);
      const { error: revertError } = await supabaseAdmin
        .from("users")
        .update({ phone_number: user.phone_number })
        .eq("id", user.id);
      if (revertError) console.error("[auth/phone/change] revert failed:", revertError.message);
      return c.json(UNAVAILABLE, 503);
    }
  }

  return c.json({ user: publicUser(updated) }, 200);
});

export default app;
