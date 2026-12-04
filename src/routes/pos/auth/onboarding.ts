import { createMiddleware } from "hono/factory";
import { retryOnNetworkError } from "../../../lib/db-retry";
import { EMAIL_IN_USE, grantRole, initialGrantedRoles, normalizeGranted, PHONE_IN_USE } from "../../../lib/roles";
import { holdsMerchant, signOnboardToken, verifyOnboardToken } from "../../../lib/pos-auth";
import { uploadMerchantFile } from "../../../lib/merchant-upload";
import { supabaseAdmin } from "../../../lib/supabase";
import { createRoute, ErrorSchema, errorResponses, json, router } from "../../../openapi";
import type { UserRow } from "../../../types/database";
import { createMerchantStoreSchema, merchantUploadSchema, MerchantStoreResponse, MerchantUploadResponse } from "../../../validators/merchant";
import { PosVerifyOtpResponse, posOnboardingAccountSchema } from "../../../validators/pos-auth";
import { e164, ensureRoleProfile, isEmailTaken } from "../../auth/shared";
import { insertMerchantStore } from "../../merchant/shared";
import { authUserById, signInOutcome, unavailable, userById } from "./shared";

const app = router();

// ─── Onboarding: create the merchant account + first store from the POS ──
// Authenticated by the short-lived `pos_onboard` token that verify-otp / oauth
// hand out to an identity with nothing to sign in to yet. That token proves a
// Supabase identity ONLY — it is not a till token (typ differs, posAuth and
// verifyPosAccess reject it). Public w.r.t. posAuth (see ../index.ts).
const EXPIRED = { error: "Sign-in expired, start again", code: "onboarding_expired" } as const;
const onboardingAuth = createMiddleware(async (c, next) => {
  const header = c.req.header("Authorization");
  const claims = header?.startsWith("Bearer ") ? verifyOnboardToken(header.slice(7)) : null;
  if (!claims) return c.json(EXPIRED, 401);
  c.set("onboardSub" as never, claims.sub as never);
  return next();
});
app.use("/onboarding", onboardingAuth);
app.use("/onboarding/*", onboardingAuth);
const subOf = (c: { get: (k: any) => unknown }) => c.get("onboardSub") as string;

/** Fresh outcome for the identity behind the token (sliding onboarding_token). */
async function outcomeFor(c: any, sub: string) {
  const identity = await authUserById(sub);
  if (identity === "error") return unavailable(c);
  if (!identity) return c.json(EXPIRED, 401);
  const outcome = await signInOutcome(identity, c.req.header("user-agent"));
  if (outcome === "error") return unavailable(c);
  return c.json(outcome, 200);
}

const bearerOnboard = [{ bearerAuth: [] }];
const unauthorized = json(ErrorSchema, "Onboarding token missing, invalid or expired (code: onboarding_expired)");

// ─── GET /pos/auth/onboarding ────────────────────────────────────────
const stateRoute = createRoute({
  method: "get",
  path: "/onboarding",
  operationId: "posOnboardingState",
  tags: ["pos"],
  security: bearerOnboard,
  responses: { 200: json(PosVerifyOtpResponse), 401: unauthorized, 503: json(ErrorSchema, "Service unavailable") },
});
app.openapi(stateRoute, async (c) => outcomeFor(c, subOf(c)) as any);

// ─── POST /pos/auth/onboarding/account ───────────────────────────────
// No users row -> create it as a merchant (like the app's sign-up). A row that
// isn't a merchant yet -> grant merchant (like Become a Partner; the active role
// is never changed). Already a merchant -> no-op.
const accountRoute = createRoute({
  method: "post",
  path: "/onboarding/account",
  operationId: "posOnboardingAccount",
  tags: ["pos"],
  security: bearerOnboard,
  request: { body: { ...json(posOnboardingAccountSchema), required: true } },
  responses: {
    200: json(PosVerifyOtpResponse),
    400: errorResponses[400],
    401: unauthorized,
    409: json(ErrorSchema, "email_in_use / phone_in_use"),
    503: json(ErrorSchema, "Service unavailable"),
  },
});
app.openapi(accountRoute, async (c) => {
  const sub = subOf(c);
  const body = c.req.valid("json");
  const identity = await authUserById(sub);
  if (identity === "error") return unavailable(c);
  if (!identity) return c.json(EXPIRED, 401);
  const row = await userById(sub);
  if (row === "error") return unavailable(c);

  if (row) {
    if (!holdsMerchant(row)) {
      const { granted, added } = grantRole(normalizeGranted(row.granted_roles, row.role), "merchant");
      if (added) {
        const { error } = await supabaseAdmin.from("users").update({ granted_roles: granted }).eq("id", row.id);
        if (error) return c.json({ error: error.message }, 400);
      }
      await ensureRoleProfile(row.id, "merchant");
    }
    return (await outcomeFor(c, sub)) as any;
  }

  // New account: the details form, like the app's sign-up.
  if (!body.first_name || !body.last_name) {
    return c.json({ error: "First and last name are required" }, 400);
  }
  // A phone sign-in has the verified number; a Google/Apple one has the email.
  const email = body.email ?? identity.email ?? null;
  if (!identity.phone && !email) return c.json({ error: "An email is required" }, 400);
  if (email) {
    let taken: boolean;
    try {
      taken = await isEmailTaken(email, sub);
    } catch {
      return unavailable(c);
    }
    if (taken) return c.json({ error: "This email is already used by another account", code: EMAIL_IN_USE }, 409);
  }

  const { error: insertError, status } = await retryOnNetworkError(() =>
    supabaseAdmin
      .from("users")
      .insert({
        id: sub,
        ...(identity.phone ? { phone_number: e164(identity.phone) } : {}),
        first_name: body.first_name!,
        last_name: body.last_name!,
        middle_name: body.middle_name || null,
        email,
        role: "merchant",
        granted_roles: initialGrantedRoles("merchant"),
        signup_role: "merchant",
      })
      .select("*")
      .single()
  );
  if (insertError) {
    if (status === 0) return unavailable(c);
    if (insertError.code === "23505") {
      // Our own earlier attempt may have landed (response lost) — then it's this user's row.
      const own = await userById(sub);
      if (own === "error") return unavailable(c);
      if (!own) return c.json({ error: "This phone number is already linked to another account", code: PHONE_IN_USE }, 409);
    } else {
      return c.json({ error: insertError.message }, 400);
    }
  }
  await ensureRoleProfile(sub, "merchant");
  return (await outcomeFor(c, sub)) as any;
});

/** The signed-in merchant row, or a ready 403/503 response. */
async function requireMerchant(c: any): Promise<UserRow | Response> {
  const row = await userById(subOf(c));
  if (row === "error") return unavailable(c);
  if (!row || !holdsMerchant(row)) return c.json({ error: "This account is not a merchant", code: "not_merchant" }, 403);
  return row;
}

// ─── POST /pos/auth/onboarding/uploads ───────────────────────────────
const uploadRoute = createRoute({
  method: "post",
  path: "/onboarding/uploads",
  operationId: "posOnboardingUpload",
  tags: ["pos"],
  security: bearerOnboard,
  request: { body: { ...json(merchantUploadSchema), required: true } },
  responses: {
    200: json(MerchantUploadResponse),
    400: errorResponses[400],
    401: unauthorized,
    403: errorResponses[403],
    413: json(ErrorSchema, "File too large"),
    503: json(ErrorSchema, "Service unavailable"),
  },
});
app.openapi(uploadRoute, async (c) => {
  const row = await requireMerchant(c);
  if (row instanceof Response) return row as any;
  const res = await uploadMerchantFile(row.id, c.req.valid("json"));
  return res.status === 200 ? c.json(res.body, 200) : c.json(res.body, res.status);
});

// ─── POST /pos/auth/onboarding/stores ────────────────────────────────
const storeRoute = createRoute({
  method: "post",
  path: "/onboarding/stores",
  operationId: "posOnboardingCreateStore",
  tags: ["pos"],
  security: bearerOnboard,
  request: { body: { ...json(createMerchantStoreSchema), required: true } },
  responses: {
    201: json(MerchantStoreResponse, "Created"),
    400: errorResponses[400],
    401: unauthorized,
    403: errorResponses[403],
    503: json(ErrorSchema, "Service unavailable"),
  },
});
app.openapi(storeRoute, async (c) => {
  const row = await requireMerchant(c);
  if (row instanceof Response) return row as any;
  const res = await insertMerchantStore(row.id, c.req.valid("json"));
  if ("error" in res) return c.json({ error: res.error }, 400);
  return c.json({ store: res.store }, 201);
});

export default app;
