import { supabaseAdmin } from "../../lib/supabase";
import { auth } from "../../middleware/auth";
import { bearer, createRoute, errorResponses, json, router } from "../../openapi";
import { MessageResponse, setupPinSchema } from "../../validators/auth";
import { PinError } from "../../validators/transactions";
import { hashPin, isPinResetVerified, PIN_UNLOCKED } from "../../lib/pin";

const app = router();

// ─── Setup PIN ───────────────────────────────────────────────────────
// A first PIN needs only the session. REPLACING an existing PIN (forgot PIN)
// needs a fresh SMS verification (POST /auth/pin/reset/send + /verify): a
// logged-in phone alone cannot take over the wallet PIN. The verification is
// single use, and replacing the PIN never clears an active lockout.
const route = createRoute({
  method: "post",
  path: "/pin/setup",
  operationId: "setupPin",
  tags: ["auth"],
  security: bearer,
  middleware: [auth] as const,
  request: { body: { ...json(setupPinSchema), required: true } },
  responses: {
    200: json(MessageResponse),
    400: errorResponses[400],
    401: errorResponses[401],
    403: json(PinError, "A PIN already exists: verify the phone number first (code: pin_reset_required)"),
    404: errorResponses[404],
  },
});

app.openapi(route, async (c) => {
  const body = c.req.valid("json");
  const userId = c.get("userId");

  // Read fresh: the auth middleware's user row may be stale.
  const { data: row, error: readError } = await supabaseAdmin
    .from("users")
    .select("pin_hash, pin_reset_verified_until")
    .eq("id", userId)
    .maybeSingle();
  if (readError) return c.json({ error: readError.message }, 400);
  if (!row) return c.json({ error: "User not found" }, 404);

  const pinHash = await hashPin(body.pin);
  const resetRequired = () =>
    c.json(
      { error: "Verify your phone number to reset the PIN", code: "pin_reset_required" as const },
      403
    );

  if (row.pin_hash) {
    if (!isPinResetVerified(row.pin_reset_verified_until)) return resetRequired();
    // Consume the verification in the same write (compare-and-set), so two
    // racing requests cannot both use it. The lockout counters stay as they are.
    // `.gt(now)` (never null) rather than echoing the timestamp string read above:
    // a round-tripped string can differ in format and fail a legit reset.
    const { data: updated, error } = await supabaseAdmin
      .from("users")
      .update({ pin_hash: pinHash, pin_reset_verified_until: null })
      .eq("id", userId)
      .gt("pin_reset_verified_until", new Date().toISOString())
      .select("id");
    if (error) return c.json({ error: error.message }, 400);
    if (!updated?.length) return resetRequired();
  } else {
    // No PIN yet. `pin_hash is null` keeps a PIN set meanwhile from being overwritten.
    const { data: updated, error } = await supabaseAdmin
      .from("users")
      .update({ pin_hash: pinHash, pin_reset_verified_until: null, ...PIN_UNLOCKED })
      .eq("id", userId)
      .is("pin_hash", null)
      .select("id");
    if (error) return c.json({ error: error.message }, 400);
    if (!updated?.length) return resetRequired();
  }

  return c.json({ message: "PIN set successfully" }, 200);
});

export default app;
