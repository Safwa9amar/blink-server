import { z } from "../openapi";

const phone = z.string().regex(/^\+\d{9,15}$/, "Phone must be in international format (e.g. +213XXXXXXXXX)");
const pin = z.string().regex(/^\d{4,6}$/, "PIN must be 4 to 6 digits");
const staffRole = z.enum(["manager", "cashier", "repair"]).openapi("PosStaffRole");

export const posSendOtpSchema = z.object({ phone }).openapi("PosSendOtpBody");
export const posVerifyOtpSchema = z
  .object({ phone, token: z.string().length(6, "OTP must be 6 digits") })
  .openapi("PosVerifyOtpBody");
export const posSelectStoreSchema = z
  .object({ pick_token: z.string().min(10), store_id: z.string().uuid() })
  .openapi("PosSelectStoreBody");
export const posHandoffSchema = z.object({ code: z.string().min(10) }).openapi("PosHandoffBody");
export const posRefreshSchema = z.object({ refresh_token: z.string().min(10) }).openapi("PosRefreshBody");
export const posSwitchStoreSchema = z.object({ store_id: z.string().uuid() }).openapi("PosSwitchStoreBody");
export const posUnlockSchema = z.object({ staff_id: z.string().uuid(), pin }).openapi("PosUnlockBody");
/** Re-locking the till needs the OWNER's Blink PIN so a cashier cannot elevate. */
export const posLockSchema = z.object({ pin: z.string().regex(/^\d{4,6}$/) }).openapi("PosLockBody");

/** `pin` = the new till PIN (4 to 6 digits) or null to remove it; `account_pin` = the owner's Blink account PIN. */
export const posSetOwnerPinSchema = z.object({ pin: pin.nullable(), account_pin: pin }).openapi("PosSetOwnerPinBody");
export const PosOwnerPinResponse = z.object({ has_owner_pin: z.boolean() }).openapi("PosOwnerPinResponse");

export const PosMessage = z.object({ message: z.string() }).openapi("PosMessage");

export const PosStoreBrief = z
  .object({ id: z.string(), name: z.string(), logo: z.string().nullable(), status: z.string() })
  .openapi("PosStoreBrief");
const staffTitle = z.string().trim().max(40).nullable();
/** Stored per-staff overrides {permission key: boolean}; null = the base role's defaults. Keys: src/lib/pos-permissions.ts. */
const staffPermissions = z.record(z.string(), z.boolean()).nullable();
export const PosStaffBrief = z
  .object({
    id: z.string(),
    name: z.string(),
    role: staffRole,
    title: staffTitle.describe("Label shown instead of the role name"),
    permissions: staffPermissions.describe("Stored overrides over the role defaults (not the effective set)"),
  })
  .openapi("PosStaffBrief");
/** The lock screen's list: no admin fields, no permissions. */
export const PosStaffPick = z.object({ id: z.string(), name: z.string(), role: staffRole, title: staffTitle }).openapi("PosStaffPick");

export const PosTokens = z
  .object({
    access_token: z.string(),
    refresh_token: z.string(),
    expires_at: z.string().describe("ISO time the access token expires (12 h)"),
    user: z.object({
      id: z.string(),
      full_name: z.string(),
      phone: z.string().nullable(),
      avatar: z.string().nullable(),
    }),
    store: z.object({ id: z.string(), name: z.string(), logo: z.string().nullable() }),
    staff: PosStaffBrief.nullable().describe("The staff member who unlocked the till; null = the owner"),
  })
  .openapi("PosTokens");

const PosTokensOutcome = z
  .object({
    needs_store: z.literal(false),
    needs_onboarding: z.literal(false).optional(),
    tokens: PosTokens.describe("The signed-in session"),
  })
  .openapi("PosSignedInOutcome");
const PosPickOutcome = z
  .object({
    needs_store: z.literal(true),
    needs_onboarding: z.literal(false).optional(),
    pick_token: z.string().describe("Send to /pos/auth/select-store (5 min)"),
    stores: z.array(PosStoreBrief),
  })
  .openapi("PosPickStoreOutcome");

export const PosOnboardingInfo = z
  .object({
    step: z.enum(["account", "store", "review"]).describe("account: details form; store: create the first store; review: stores exist but none is active yet"),
    account_exists: z.boolean().describe("A Blink account already exists for this identity (it only needs the merchant role)"),
    prefill: z.object({
      first_name: z.string().nullable(),
      middle_name: z.string().nullable(),
      last_name: z.string().nullable(),
      email: z.string().nullable(),
      phone: z.string().nullable(),
    }),
    stores: z.array(PosStoreBrief),
  })
  .openapi("PosOnboardingInfo");
const PosOnboardingOutcome = z
  .object({
    needs_store: z.literal(false),
    needs_onboarding: z.literal(true),
    onboarding_token: z.string().describe("Bearer for /pos/auth/onboarding* (60 min, renewed on every response); never grants till access"),
    onboarding: PosOnboardingInfo,
  })
  .openapi("PosOnboardingOutcome");

/** What every POS sign-in path answers: signed in, pick a store, or finish creating the account / store. */
export const PosVerifyOtpResponse = z
  .union([PosTokensOutcome, PosPickOutcome, PosOnboardingOutcome])
  .openapi("PosVerifyOtpResponse");

const nameField = z.string().trim().min(2).max(50);
export const posOnboardingAccountSchema = z
  .object({
    first_name: nameField.optional(),
    middle_name: z.string().trim().max(50).optional(),
    last_name: nameField.optional(),
    email: z.string().trim().email().optional(),
  })
  .openapi("PosOnboardingAccountBody");

export const PosMeResponse = z
  .object({
    user: PosTokens.shape.user,
    store: PosTokens.shape.store,
    stores: z.array(PosStoreBrief),
    staff: PosStaffBrief.nullable(),
  })
  .openapi("PosMeResponse");

export const PosStaffRow = z
  .object({
    id: z.string(),
    name: z.string(),
    role: staffRole,
    title: staffTitle,
    permissions: staffPermissions,
    is_active: z.boolean(),
    created_at: z.string(),
    updated_at: z.string(),
  })
  .openapi("PosStaffRow");
export const PosStaffListResponse = z.object({ staff: z.array(PosStaffRow) }).openapi("PosStaffListResponse");
export const PosStaffResponse = z.object({ staff: PosStaffRow }).openapi("PosStaffResponse");
/** Staff who can sign in on this till (no admin fields) — what the lock screen lists. */
export const PosStaffPickResponse = z.object({ staff: z.array(PosStaffPick) }).openapi("PosStaffPickResponse");

export const createPosStaffSchema = z
  .object({ name: z.string().trim().min(1).max(80), role: staffRole, pin, title: staffTitle.optional(), permissions: staffPermissions.optional() }).openapi("PosStaffCreate");
export const updatePosStaffSchema = z
  .object({
    name: z.string().trim().min(1).max(80).optional(),
    role: staffRole.optional(),
    pin: pin.optional(),
    is_active: z.boolean().optional(),
    title: staffTitle.optional(),
    permissions: staffPermissions.optional(),
  })
  .openapi("PosStaffUpdate");
