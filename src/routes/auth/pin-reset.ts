import {
  checkSend,
  checkVerifyAttempt,
  phoneConfirmedFor,
  type PinResetState,
} from "../../lib/pin-reset";
import { sendPhoneOtp, verifyPhoneOtp } from "../../lib/phone-otp";
import { PIN_RESET_WINDOW_MS } from "../../lib/pin";
import { supabaseAdmin } from "../../lib/supabase";
import { auth } from "../../middleware/auth";
import { bearer, createRoute, errorResponses, json, router } from "../../openapi";
import { MessageResponse, PinResetError, pinResetVerifySchema } from "../../validators/auth";
import { e164 } from "./shared";

const app = router();

const STATE_COLUMNS =
  "pin_reset_failed_attempts, pin_reset_locked_until, pin_reset_last_sent_at, pin_reset_send_window_start, pin_reset_send_count";

async function readState(userId: string): Promise<PinResetState | null> {
  const { data } = await supabaseAdmin.from("users").select(STATE_COLUMNS).eq("id", userId).maybeSingle();
  if (!data) return null;
  return {
    failed: data.pin_reset_failed_attempts ?? 0,
    lockedUntil: data.pin_reset_locked_until ?? null,
    lastSentAt: data.pin_reset_last_sent_at ?? null,
    sendWindowStart: data.pin_reset_send_window_start ?? null,
    sendCount: data.pin_reset_send_count ?? 0,
  };
}

/**
 * Re-read, decide and store in one compare-and-set on `counterColumn`, so parallel
 * requests cannot each pass the same limit. Gives up (as rate limited) after a few
 * lost races.
 */
async function claim<T extends { ok: boolean }>(
  userId: string,
  decide: (s: PinResetState) => T,
  toColumns: (next: T) => Record<string, unknown>,
  counterColumn: "pin_reset_failed_attempts" | "pin_reset_send_count",
  counterOf: (s: PinResetState) => number
): Promise<T | { ok: false; code: "pin_reset_rate_limited"; retry_after: number } | null> {
  for (let i = 0; i < 4; i++) {
    const state = await readState(userId);
    if (!state) return null;
    const d = decide(state);
    if (!d.ok) return d;
    const { data } = await supabaseAdmin
      .from("users")
      .update(toColumns(d))
      .eq("id", userId)
      .eq(counterColumn, counterOf(state))
      .select("id");
    if (data?.length) return d;
  }
  return { ok: false, code: "pin_reset_rate_limited", retry_after: 1 };
}

const refusalMessage = {
  pin_reset_locked: "Too many wrong codes. Try again later.",
  pin_reset_rate_limited: "Too many codes requested. Try again later.",
} as const;

/**
 * A Google/Apple account saves a phone number without confirming it; an SMS to it
 * could never open this account's own login. Checked before any code is sent or verified.
 */
async function phoneUnverified(userId: string, phone: string): Promise<boolean> {
  const { data } = await supabaseAdmin.auth.admin.getUserById(userId);
  return !phoneConfirmedFor(data?.user, phone);
}

// ─── Forgot PIN: re-verify the account by SMS ────────────────────────
// Texts a one-time code to the number saved on the signed-in account. The
// code, once verified, lets POST /auth/pin/setup replace the PIN once, within
// PIN_RESET_WINDOW_MS. It uses the same phone OTP as login (Supabase Auth).
// Limits: 60 s between texts, 5 per hour; 5 verify attempts then a 15 min lock
// (429 pin_reset_rate_limited / pin_reset_locked, with retry_after seconds).
// A saved number that was never verified (400 phone_unverified) can't be used.
const sendRoute = createRoute({
  method: "post",
  path: "/pin/reset/send",
  operationId: "sendPinResetOtp",
  tags: ["auth"],
  security: bearer,
  middleware: [auth] as const,
  responses: {
    200: json(MessageResponse),
    400: json(PinResetError, "Bad request (code: phone_unverified when the saved number was never verified)"),
    401: errorResponses[401],
    429: json(PinResetError, "code: pin_reset_rate_limited or pin_reset_locked, with retry_after seconds"),
  },
});

app.openapi(sendRoute, async (c) => {
  const user = c.get("user");
  if (!user.phone_number) {
    return c.json({ error: "No phone number on this account" }, 400);
  }
  const phone = e164(user.phone_number);
  if (await phoneUnverified(user.id, phone)) {
    return c.json({ error: "Verify your phone number first", code: "phone_unverified" as const }, 400);
  }

  const gate = await claim(
    user.id,
    (s) => checkSend(s),
    (d) => {
      const n = (d as { next: PinResetState }).next;
      return {
        pin_reset_failed_attempts: n.failed,
        pin_reset_locked_until: n.lockedUntil,
        pin_reset_last_sent_at: n.lastSentAt,
        pin_reset_send_window_start: n.sendWindowStart,
        pin_reset_send_count: n.sendCount,
      };
    },
    "pin_reset_send_count",
    (s) => s.sendCount
  );
  if (!gate) return c.json({ error: "User not found" }, 400);
  if (!gate.ok) {
    return c.json({ error: refusalMessage[gate.code], code: gate.code, retry_after: gate.retry_after }, 429);
  }

  const sent = await sendPhoneOtp(phone);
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
    400: json(PinResetError, "Bad request (code: phone_unverified when the saved number was never verified)"),
    401: errorResponses[401],
    429: json(PinResetError, "code: pin_reset_locked after 5 wrong codes (15 min, retry_after seconds)"),
  },
});

app.openapi(verifyRoute, async (c) => {
  const user = c.get("user");
  const { otp } = c.req.valid("json");
  if (!user.phone_number) {
    return c.json({ error: "No phone number on this account" }, 400);
  }
  const phone = e164(user.phone_number);
  if (await phoneUnverified(user.id, phone)) {
    return c.json({ error: "Verify your phone number first", code: "phone_unverified" as const }, 400);
  }

  // Count the attempt BEFORE checking the code: the 5th since the last text locks the flow.
  const gate = await claim(
    user.id,
    (s) => checkVerifyAttempt(s),
    (d) => {
      const n = (d as { next: { failed: number; lockedUntil: string | null } }).next;
      return { pin_reset_failed_attempts: n.failed, pin_reset_locked_until: n.lockedUntil };
    },
    "pin_reset_failed_attempts",
    (s) => s.failed
  );
  if (!gate) return c.json({ error: "User not found" }, 400);
  if (!gate.ok) {
    return c.json({ error: refusalMessage[gate.code], code: gate.code, retry_after: gate.retry_after }, 429);
  }

  const verified = await verifyPhoneOtp(phone, otp);
  if (!verified.ok) return c.json({ error: verified.error }, verified.status);
  // The code must have opened THIS account's own login (a Google/Apple account
  // whose number was never verified opens an empty phone-only login instead).
  if (verified.user.id !== user.id) {
    return c.json({ error: "This number is not verified on your account" }, 400);
  }

  const until = new Date(Date.now() + PIN_RESET_WINDOW_MS).toISOString();
  const { error } = await supabaseAdmin
    .from("users")
    .update({ pin_reset_verified_until: until, pin_reset_failed_attempts: 0, pin_reset_locked_until: null })
    .eq("id", user.id);
  if (error) return c.json({ error: error.message }, 400);

  return c.json({ message: "Phone number verified" }, 200);
});

export default app;
