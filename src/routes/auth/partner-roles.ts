import { isAuthOutage } from "../../lib/auth-outage";
import {
  phoneSpellings,
  BUSINESS_PHONE_IN_USE,
  BUSINESS_PHONE_IS_PERSONAL,
  BUSINESS_PHONE_REQUIRED,
  canAddRole,
  grantRole,
  needsBusinessPhone,
  normalizeGranted,
  ROLE_NOT_ALLOWED,
} from "../../lib/roles";
import { supabaseAdmin } from "../../lib/supabase";
import { auth } from "../../middleware/auth";
import { bearer, createRoute, ErrorSchema, errorResponses, json, router } from "../../openapi";
import type { UserRow } from "../../types/database";
import { AuthProfileResponse, partnerRoleSchema } from "../../validators/auth";
import { authProfilePayload } from "./profile-payload";
import { e164, ensureRoleProfile } from "./shared";

const app = router();

// ─── Unlock a partner role (Become a Partner) ───────────────────────
// Adds rider / merchant / agent to users.granted_roles and creates that role's
// profile row(s); agents also get their blank `under_review` shop
// (ensureRoleProfile). Idempotent. Never changes the active role — that's
// POST /auth/active-role. The role is unlocked at once; each role's own checks
// (rider verification, agent shop review, store review) gate real work.
//
// Which roles an account may add depends on the role it signed up as
// (canAddRole): a customer every partner role, an agent or a rider merchant
// only, a merchant agent only. Merchant needs a business number, a second
// number that is never the account's own, proved by SMS code: the app runs
// POST /auth/otp/send + /auth/otp/verify on it and sends the access token
// here as `business_phone_token`. An account that is already a merchant gives
// another one when it adds agent.
const route = createRoute({
  method: "post",
  path: "/partner-roles",
  operationId: "grantPartnerRole",
  tags: ["auth"],
  security: bearer,
  middleware: [auth] as const,
  request: { body: { ...json(partnerRoleSchema), required: true } },
  responses: {
    200: json(AuthProfileResponse),
    400: errorResponses[400],
    401: errorResponses[401],
    403: json(ErrorSchema, "The account's sign-up role may not add this role (code: role_not_allowed)"),
    404: errorResponses[404],
    409: json(ErrorSchema, "The business number is already in use (code: business_phone_in_use)"),
    503: json(ErrorSchema, "Supabase unreachable — safe to retry"),
  },
});

app.openapi(route, async (c) => {
  const user = c.get("user");
  const { role, business_phone_token } = c.req.valid("json");
  const held = normalizeGranted(user.granted_roles, user.role);
  const { granted, added } = grantRole(held, role);
  const unavailable = () =>
    c.json({ error: "Service temporarily unavailable, please retry" }, 503);

  if (added && !canAddRole(user.signup_role, role)) {
    return c.json(
      { error: `A ${user.signup_role} account can't add ${role}`, code: ROLE_NOT_ALLOWED },
      403,
    );
  }

  // The business number, checked before anything is written. `phoneLoginId` is
  // the empty phone-only login the SMS code created for it, removed at the end.
  let businessPhone: string | null = null;
  let phoneLoginId: string | null = null;
  if (added && needsBusinessPhone(role, held)) {
    if (!business_phone_token) {
      return c.json({ error: "A verified business number is required", code: BUSINESS_PHONE_REQUIRED }, 400);
    }
    let phoneAuth = await supabaseAdmin.auth.getUser(business_phone_token);
    if (isAuthOutage(phoneAuth.error)) phoneAuth = await supabaseAdmin.auth.getUser(business_phone_token);
    if (isAuthOutage(phoneAuth.error)) return unavailable();
    const phoneUser = phoneAuth.data.user;
    if (phoneAuth.error || !phoneUser?.phone) {
      return c.json({ error: "Phone verification expired — verify the business number again" }, 400);
    }
    const phone = e164(phoneUser.phone);

    // users.phone_number is E.164 on newer rows and local ("05…") on older ones.
    const spellings = phoneSpellings(phone);

    if (phoneUser.id === user.id || (user.phone_number && spellings.includes(user.phone_number))) {
      return c.json(
        { error: "The business number must differ from your account number", code: BUSINESS_PHONE_IS_PERSONAL },
        400,
      );
    }

    const inUse = () =>
      c.json({ error: "This number is already in use", code: BUSINESS_PHONE_IN_USE }, 409);

    // Another account's own number: its login (a users row, or an email
    // login without one yet) or the number saved on its profile.
    const { data: accounts, error: accountsError } = await supabaseAdmin
      .from("users")
      .select("id")
      .or([`id.eq.${phoneUser.id}`, ...spellings.map((n) => `phone_number.eq."${n}"`)].join(","))
      .limit(1);
    if (accountsError) return unavailable();
    if (accounts.length || phoneUser.email) return inUse();

    // Another business's number. This account's own number for the same role
    // is a retry after a lost response; for its other role it is taken (the
    // agent number is apart from the merchant one).
    const { data: taken, error: takenError } = await supabaseAdmin
      .from("business_phones")
      .select("user_id, role")
      .eq("phone_number", phone)
      .maybeSingle();
    if (takenError) return unavailable();
    if (taken && !(taken.user_id === user.id && taken.role === role)) return inUse();

    businessPhone = phone;
    phoneLoginId = phoneUser.id;
  }

  // Safety writes run BEFORE the grant: if one fails nothing is granted yet,
  // so a retry computes the same `added`/`user.role` and repeats them.

  // A newly unlocked agent must go through staff review. ensureRoleProfile
  // reuses ANY existing shop, including one left approved from before the
  // lockdown or from the old self-serve /auth/role, which would grant instant
  // cash access. Resetting all shops is intended: rejected shops are re-queued
  // as a fresh application. Existing agents (added=false) are unaffected.
  if (added && role === "agent") {
    const { error: shopError } = await supabaseAdmin
      .from("agent_shops")
      .update({ review_status: "under_review" })
      .eq("user_id", user.id);
    if (shopError) return c.json({ error: shopError.message }, 400);
  }

  // rider_profiles.is_available now defaults to false, but dispatch offers jobs on
  // that flag alone: a non-active rider must always be offline. Create the row
  // offline if missing, then force it offline if it already existed.
  if (role === "rider" && user.role !== "rider") {
    const { error: createError } = await supabaseAdmin
      .from("rider_profiles")
      .upsert(
        { user_id: user.id, is_available: false },
        { onConflict: "user_id", ignoreDuplicates: true },
      );
    if (createError) return c.json({ error: createError.message }, 400);
    const { error: offlineError } = await supabaseAdmin
      .from("rider_profiles")
      .update({ is_available: false })
      .eq("user_id", user.id);
    if (offlineError) return c.json({ error: offlineError.message }, 400);
  }

  if (businessPhone) {
    const { error: phoneError } = await supabaseAdmin
      .from("business_phones")
      .upsert(
        { user_id: user.id, role, phone_number: businessPhone, verified_at: new Date().toISOString() },
        { onConflict: "user_id,role" },
      );
    if (phoneError) {
      // The unique number: another account took it since the check above.
      if (phoneError.code === "23505") {
        return c.json({ error: "This number is already in use", code: BUSINESS_PHONE_IN_USE }, 409);
      }
      return c.json({ error: phoneError.message }, 400);
    }
  }

  // Use the row the DB hands back (normalised by the trigger), not an
  // in-memory copy: the payload must reflect what was actually persisted.
  let row: UserRow = user;
  if (added) {
    const { data, error } = await supabaseAdmin
      .from("users")
      .update({ granted_roles: granted })
      .eq("id", user.id)
      .select("*")
      .single();
    if (error || !data) {
      return c.json({ error: error?.message ?? "User profile not found" }, 400);
    }
    row = data as UserRow;
  }

  // Idempotent; for agent this creates the blank shop (defaults to under_review).
  await ensureRoleProfile(user.id, role);

  if (businessPhone) {
    // The agent's business number is its shop's contact number until the agent sets one.
    if (role === "agent") {
      await supabaseAdmin
        .from("agent_shops")
        .update({ phone_number: businessPhone })
        .eq("user_id", user.id)
        .is("phone_number", null);
    }
    // The SMS code left an empty phone-only login for the number. Remove it:
    // the number is a business contact, not a way into an account. A failure
    // is harmless (sign-up refuses a business number: /auth/otp/register).
    if (phoneLoginId) {
      const { error: loginError } = await supabaseAdmin.auth.admin.deleteUser(phoneLoginId);
      if (loginError) {
        console.error("[auth/partner-roles] removing the business number's login failed:", loginError.message);
      }
    }
  }

  return c.json(await authProfilePayload(row), 200);
});

export default app;
