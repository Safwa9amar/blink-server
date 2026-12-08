import { z } from "@hono/zod-openapi";

export const MerchantBenefitSchema = z
  .object({
    id: z.string(),
    partner_name: z.string(),
    offer_text: z.string(),
    offer_title: z.string(),
    subtext: z.string().nullable(),
    category: z.enum(["supplies", "services", "other"]),
    image_url: z.string().nullable(),
    about_text: z.string().nullable(),
    redeem_steps: z.array(z.string()),
    terms: z.array(z.string()),
    phone: z.string().nullable(),
    location: z.string().nullable(),
    valid_until: z.string().nullable(),
  })
  .openapi("MerchantBenefit");

export const MerchantBenefitListResponse = z
  .object({ benefits: z.array(MerchantBenefitSchema) })
  .openapi("MerchantBenefitListResponse");
export const MerchantBenefitResponse = z
  .object({ benefit: MerchantBenefitSchema })
  .openapi("MerchantBenefitResponse");

export const MerchantChallengeSchema = z
  .object({
    id: z.string(),
    title: z.string(),
    image_url: z.string().nullable(),
    rules: z.string(),
    reward_amount: z.number(),
    /** available (not joined) · ongoing (joined) · won · lost · gave_up */
    status: z.enum(["available", "ongoing", "won", "lost", "gave_up"]),
    is_new: z.boolean(),
    starts_at: z.string(),
    ends_at: z.string(),
    /** Delivered orders so far / orders needed. */
    progress_current: z.number().int(),
    progress_target: z.number().int(),
    /** Orders rejected or canceled by the store since joining. */
    cancellations: z.number().int(),
    max_cancellations: z.number().int().nullable(),
  })
  .openapi("MerchantChallenge");

export const MerchantChallengeListResponse = z
  .object({ challenges: z.array(MerchantChallengeSchema) })
  .openapi("MerchantChallengeListResponse");
export const MerchantChallengeResponse = z
  .object({ challenge: MerchantChallengeSchema })
  .openapi("MerchantChallengeResponse");
