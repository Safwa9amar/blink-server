import { PHONE_VERIFICATION_REQUIRED, withoutPhone } from "../../lib/phone-change";
import { supabaseAdmin } from "../../lib/supabase";
import { auth } from "../../middleware/auth";
import { bearer, createRoute, ErrorSchema, errorResponses, json, router } from "../../openapi";
import { AuthUserResponse, updateProfileSchema, publicUser } from "../../validators/auth";

const app = router();

// ─── Update Profile ──────────────────────────────────────────────────
// Not the phone number: a different one needs an SMS code (./change-phone.ts).
const route = createRoute({
  method: "patch",
  path: "/profile",
  operationId: "updateAuthProfile",
  tags: ["auth"],
  security: bearer,
  middleware: [auth] as const,
  request: { body: { ...json(updateProfileSchema), required: true } },
  responses: {
    200: json(AuthUserResponse),
    400: json(ErrorSchema, "Bad request (code: phone_verification_required when the body carries a different phone number)"),
    401: errorResponses[401],
    404: errorResponses[404],
  },
});

app.openapi(route, async (c) => {
  const userId = c.get("userId");
  const saved = c.get("user");
  const patch = withoutPhone(c.req.valid("json"), saved.phone_number);
  if (!patch.ok) {
    return c.json(
      { error: "Changing your phone number needs an SMS code. Update the Blink app, then try again.", code: PHONE_VERIFICATION_REQUIRED },
      400,
    );
  }
  // Only the unchanged number was sent: nothing to write.
  if (Object.keys(patch.body).length === 0) return c.json({ user: publicUser(saved) }, 200);

  const { data, error } = await supabaseAdmin
    .from("users")
    .update(patch.body)
    .eq("id", userId)
    .select()
    .single();

  if (error) {
    return c.json({ error: error.message }, 400);
  }

  return c.json({ user: publicUser(data) }, 200);
});

export default app;
