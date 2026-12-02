import { z } from "@hono/zod-openapi";

export const applyReferralSchema = z
  .object({
    code: z.string().trim().min(1, "Referral code is required"),
  })
  .openapi("ApplyReferralBody");

export const ReferralItemSchema = z
  .object({
    id: z.string(),
    friend_name: z.string(),
    friend_phone: z.string(),
    status: z.enum(["completed", "pending", "cancelled"]),
    reward: z.number(),
    date: z.string(),
    service: z.string(),
    claimed: z.boolean(),
  })
  .openapi("ReferralItem");

export const ReferralStatsSchema = z
  .object({
    total_earned: z.number(),
    successful_referrals: z.number(),
    pending_invites: z.number(),
    available_balance: z.number(),
  })
  .openapi("ReferralStats");

export const AppliedReferralSchema = z
  .object({
    code: z.string(),
    discount_amount: z.number(),
    applied_at: z.string(),
  })
  .openapi("AppliedReferral");

export const ReferralOverviewResponse = z
  .object({
    referral_code: z.string(),
    invite_url: z.string(),
    reward_amount: z.number(),
    currency: z.string(),
    stats: ReferralStatsSchema,
    referrals: z.array(ReferralItemSchema),
    applied_referral: AppliedReferralSchema.nullable(),
  })
  .openapi("ReferralOverviewResponse");

export const ApplyReferralResponse = z
  .object({
    success: z.boolean(),
    discount_amount: z.number(),
    coupon_code: z.string().optional(),
  })
  .openapi("ApplyReferralResponse");

// ─── Staff (admin-referrals, commerce_admin) ─────────────────────────

export const REFERRAL_ADMIN_STATUSES = ["pending", "held", "completed", "cancelled"] as const;
export const REFERRAL_FLAGS = ["same_address", "same_name", "burst"] as const;

export const ReferralSettingsSchema = z
  .object({
    reward_amount: z.number(),
    discount_amount: z.number(),
    min_order: z.number(),
    enabled: z.boolean(),
    updated_by: z.string().nullable(),
    updated_at: z.string().nullable(),
  })
  .openapi("ReferralSettings");

export const ReferralSettingsResponse = z
  .object({ settings: ReferralSettingsSchema })
  .openapi("ReferralSettingsResponse");

export const updateReferralSettingsSchema = z
  .object({
    reward_amount: z.number().min(0).max(5000),
    discount_amount: z.number().min(0).max(5000),
    min_order: z.number().min(0).max(20000),
    enabled: z.boolean(),
  })
  .openapi("UpdateReferralSettingsBody");

export const listAdminReferralsSchema = z.object({
  status: z.enum(REFERRAL_ADMIN_STATUSES).optional(),
  flag: z.enum(REFERRAL_FLAGS).optional(),
  q: z.string().trim().max(100).optional(),
  page: z.coerce.number().int().positive().default(1),
  limit: z.coerce.number().int().positive().max(100).default(25),
});

const PersonSchema = z.object({ id: z.string(), name: z.string(), phone: z.string().nullable() });

export const AdminReferralSchema = z
  .object({
    id: z.string(),
    referrer: PersonSchema,
    friend: PersonSchema.nullable(),
    code: z.string(),
    status: z.enum(REFERRAL_ADMIN_STATUSES),
    reward_amount: z.number(),
    discount_amount: z.number(),
    flags: z.array(z.enum(REFERRAL_FLAGS)),
    created_at: z.string(),
    completed_at: z.string().nullable(),
    order_id: z.string().nullable(),
    status_reason: z.string().nullable(),
  })
  .openapi("AdminReferral");

export const AdminReferralListResponse = z
  .object({
    referrals: z.array(AdminReferralSchema),
    pagination: PaginationShape(),
    summary: z.object({
      total: z.number().int(),
      this_week: z.number().int(),
      completed: z.number().int(),
      reward_total: z.number(),
      flagged_open: z.number().int(),
    }),
  })
  .openapi("AdminReferralListResponse");

export const AdminReferralResponse = z.object({ referral: AdminReferralSchema }).openapi("AdminReferralResponse");

export const referralActionSchema = z
  .object({ reason: z.string().trim().min(5).max(500) })
  .openapi("ReferralActionBody");

function PaginationShape() {
  return z.object({ page: z.number().int(), limit: z.number().int(), total: z.number().int() });
}
