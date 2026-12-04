import { bearer, createRoute, ErrorSchema, errorResponses, json, router } from "../../../openapi";
import { PosVerifyOtpResponse } from "../../../validators/pos-auth";
import { getBearerUser } from "../../auth/shared";
import { signInOutcome, unavailable } from "./shared";

const app = router();

// ─── POST /pos/auth/oauth ────────────────────────────────────────────
// Google / Apple sign-in for the POS. The web till completes the OAuth flow
// against Supabase itself, then sends the resulting Supabase access token here
// (verified in-handler: a brand-new identity has no users row yet). Answers
// exactly like verify-otp: tokens, a store picker, or onboarding.
const route = createRoute({
  method: "post",
  path: "/oauth",
  operationId: "posOAuthSignIn",
  tags: ["pos"],
  // Supabase access token from the Google/Apple OAuth flow.
  security: bearer,
  responses: {
    200: json(PosVerifyOtpResponse),
    401: errorResponses[401],
    503: json(ErrorSchema, "Service unavailable (or pos_not_configured)"),
  },
});
app.openapi(route, async (c) => {
  const bearerUser = await getBearerUser(c.req.header("Authorization"));
  if ("error" in bearerUser) return c.json({ error: bearerUser.error }, bearerUser.status);
  const outcome = await signInOutcome(bearerUser.user, c.req.header("user-agent"));
  if (outcome === "error") return unavailable(c);
  return c.json(outcome, 200);
});

export default app;
