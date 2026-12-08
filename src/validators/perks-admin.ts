import { z } from "@hono/zod-openapi";
import { AUDIENCES } from "../lib/perks-admin";

export const AudienceParam = z.object({
  audience: z.enum(AUDIENCES).openapi({ param: { name: "audience", in: "path" } }),
});

export const AudienceIdParam = AudienceParam.extend({
  id: z.string().uuid().openapi({ param: { name: "id", in: "path" } }),
});

const date = z.string().datetime({ offset: true });

/** One schema for rider and agent challenges: the audience picks which target applies. */
const challengeBase = z.object({
  title: z.string().trim().min(1).max(120),
  image_url: z.string().url().nullable().optional(),
  rules: z.string().trim().min(1).max(2000),
  reward_amount: z.number().min(0).max(50000),
  target_trips: z.number().int().min(1).max(100000).optional().openapi({ description: "rider challenges" }),
  target_operations: z.number().int().min(1).max(100000).optional().openapi({ description: "agent challenges" }),
  target_orders: z.number().int().min(1).max(100000).optional().openapi({ description: "merchant challenges" }),
  operation_type: z.enum(["deposit", "withdrawal"]).nullable().optional().openapi({ description: "agent challenges" }),
  hour_from: z.number().int().min(0).max(23).nullable().optional(),
  hour_to: z.number().int().min(1).max(24).nullable().optional(),
  max_cancellations: z.number().int().min(0).nullable().optional(),
  starts_at: date,
  ends_at: date,
  is_active: z.boolean().optional(),
});

export const createPerkChallengeSchema = challengeBase.openapi("CreatePerkChallengeBody");
export const updatePerkChallengeSchema = challengeBase.partial().openapi("UpdatePerkChallengeBody");

export const AdminPerkChallengeSchema = z
  .object({
    id: z.string(),
    title: z.string(),
    image_url: z.string().nullable(),
    rules: z.string(),
    reward_amount: z.number(),
    target_trips: z.number().int().nullable(),
    target_operations: z.number().int().nullable(),
    target_orders: z.number().int().nullable(),
    operation_type: z.enum(["deposit", "withdrawal"]).nullable(),
    hour_from: z.number().int().nullable(),
    hour_to: z.number().int().nullable(),
    max_cancellations: z.number().int().nullable(),
    starts_at: z.string(),
    ends_at: z.string(),
    is_active: z.boolean(),
    created_at: z.string(),
    updated_at: z.string(),
    joined: z.number().int(),
    won: z.number().int(),
    paid_out: z.number(),
  })
  .openapi("AdminPerkChallenge");

export const AdminPerkChallengeListResponse = z
  .object({ challenges: z.array(AdminPerkChallengeSchema) })
  .openapi("AdminPerkChallengeListResponse");
export const AdminPerkChallengeResponse = z
  .object({ challenge: AdminPerkChallengeSchema })
  .openapi("AdminPerkChallengeResponse");

const benefitBase = z.object({
  partner_name: z.string().trim().min(1).max(120),
  offer_text: z.string().trim().min(1).max(160),
  offer_title: z.string().trim().max(200).nullable().optional(),
  subtext: z.string().trim().max(300).nullable().optional(),
  category: z.string().min(1).max(30).optional().openapi({ description: "rider: fuel | maintenance | other; agent: supplies | telecom | other; merchant: supplies | services | other" }),
  image_url: z.string().url().nullable().optional(),
  about_text: z.string().max(3000).nullable().optional(),
  redeem_steps: z.array(z.string().max(500)).max(20).optional(),
  terms: z.array(z.string().max(500)).max(30).optional(),
  phone: z.string().max(40).nullable().optional(),
  location: z.string().max(200).nullable().optional(),
  valid_until: date.nullable().optional(),
  is_active: z.boolean().optional(),
  sort_order: z.number().int().min(0).max(100000).optional(),
});

export const createPerkBenefitSchema = benefitBase.openapi("CreatePerkBenefitBody");
export const updatePerkBenefitSchema = benefitBase.partial().openapi("UpdatePerkBenefitBody");

export const AdminPerkBenefitSchema = z
  .object({
    id: z.string(),
    partner_name: z.string(),
    offer_text: z.string(),
    offer_title: z.string().nullable(),
    subtext: z.string().nullable(),
    category: z.string(),
    image_url: z.string().nullable(),
    about_text: z.string().nullable(),
    redeem_steps: z.array(z.string()),
    terms: z.array(z.string()),
    phone: z.string().nullable(),
    location: z.string().nullable(),
    valid_until: z.string().nullable(),
    is_active: z.boolean(),
    sort_order: z.number().int(),
    created_at: z.string(),
    updated_at: z.string(),
  })
  .openapi("AdminPerkBenefit");

export const AdminPerkBenefitListResponse = z
  .object({ benefits: z.array(AdminPerkBenefitSchema) })
  .openapi("AdminPerkBenefitListResponse");
export const AdminPerkBenefitResponse = z
  .object({ benefit: AdminPerkBenefitSchema })
  .openapi("AdminPerkBenefitResponse");

export const AdminPerkOkResponse = z.object({ ok: z.literal(true) }).openapi("AdminPerkOk");
