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

export const PosMessage = z.object({ message: z.string() }).openapi("PosMessage");

export const PosStoreBrief = z
  .object({ id: z.string(), name: z.string(), logo: z.string().nullable(), status: z.string() })
  .openapi("PosStoreBrief");
export const PosStaffBrief = z.object({ id: z.string(), name: z.string(), role: staffRole }).openapi("PosStaffBrief");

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

export const PosVerifyOtpResponse = z
  .object({
    needs_store: z.boolean(),
    pick_token: z.string().optional().describe("With needs_store: send to /pos/auth/select-store (5 min)"),
    stores: z.array(PosStoreBrief).optional(),
    tokens: PosTokens.optional().describe("Without needs_store: the signed-in session"),
  })
  .openapi("PosVerifyOtpResponse");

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
    is_active: z.boolean(),
    created_at: z.string(),
    updated_at: z.string(),
  })
  .openapi("PosStaffRow");
export const PosStaffListResponse = z.object({ staff: z.array(PosStaffRow) }).openapi("PosStaffListResponse");
export const PosStaffResponse = z.object({ staff: PosStaffRow }).openapi("PosStaffResponse");
/** Staff who can sign in on this till (no admin fields) — what the lock screen lists. */
export const PosStaffPickResponse = z.object({ staff: z.array(PosStaffBrief) }).openapi("PosStaffPickResponse");

export const createPosStaffSchema = z.object({ name: z.string().trim().min(1).max(80), role: staffRole, pin }).openapi("PosStaffCreate");
export const updatePosStaffSchema = z
  .object({
    name: z.string().trim().min(1).max(80).optional(),
    role: staffRole.optional(),
    pin: pin.optional(),
    is_active: z.boolean().optional(),
  })
  .openapi("PosStaffUpdate");
