// Blink POS zakat — request/response schemas (routes/pos/zakat, rules in lib/pos-zakat.ts).
import { z } from "../openapi";

const day = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "YYYY-MM-DD")
  .refine((v) => !Number.isNaN(Date.parse(v)), "Invalid date")
  .openapi({ example: "2027-06-06" });
const calendar = z.enum(["hijri", "gregorian"]).openapi({ description: "Lunar year (2.5 %) or solar year (2.577 %)" });
const valuation = z.enum(["cost", "retail"]).openapi({ description: "Trade stock at cost price or at the till price" });
const channel = z
  .enum(["zakat_fund", "mosque", "direct", "charity", "other"])
  .openapi({ description: "zakat_fund = National Office of Awqaf and Zakat (CCP), mosque = mosque zakat box/committee, direct = to people in need" });
const money = z.number().min(0).max(99_999_999_999);

export const PosZakatSettings = z
  .object({
    hawl_date: day.nullable().openapi({ description: "Next zakat date; null until the merchant sets one" }),
    calendar,
    valuation,
    gold_price: z.number().nullable().openapi({ description: "Gram price (DZD) the merchant set; null = Blink's default" }),
    include_receivables: z.boolean(),
    deduct_supplier_debts: z.boolean(),
  })
  .openapi("PosZakatSettings");

export const posZakatSettingsBody = PosZakatSettings.partial()
  .extend({ gold_price: z.number().positive().max(10_000_000).nullable().optional() })
  .openapi("PosZakatSettingsBody");

export const PosZakatFigures = z
  .object({
    inventory_cost: z.number().openapi({ description: "Σ stock × cost price (missing cost → till price), stock > 0" }),
    inventory_retail: z.number().openapi({ description: "Σ stock × till price, stock > 0" }),
    products_in_stock: z.number().int(),
    products_missing_cost: z.number().int().openapi({ description: "In stock without a cost price (valued at the till price)" }),
    receivables: z.number().openapi({ description: "What customers owe the shop" }),
    customers_owing: z.number().int(),
    supplier_debts: z.number().openapi({ description: "What the shop owes its suppliers" }),
    suppliers_owed: z.number().int(),
    wallet: z.number().openapi({ description: "Merchant Blink wallet balance (account-wide, shared by all the merchant's stores)" }),
  })
  .openapi("PosZakatFigures");

export const PosZakatDefaults = z
  .object({
    gold_price: z.number().openapi({ description: "Blink's default gram price (DZD)" }),
    gold_price_source: z.string(),
    nisab_grams: z.number(),
    rates: z.object({ hijri: z.number(), gregorian: z.number() }),
  })
  .openapi("PosZakatDefaults");

export const PosZakatAssessment = z
  .object({
    id: z.string().uuid(),
    hawl_date: z.string(),
    calendar,
    valuation,
    inventory_value: z.number(),
    cash: z.number(),
    wallet: z.number(),
    receivables: z.number(),
    other_assets: z.number(),
    debts: z.number(),
    gold_price: z.number(),
    nisab: z.number(),
    zakatable_assets: z.number(),
    net_wealth: z.number(),
    rate: z.number(),
    zakat_due: z.number(),
    paid: z.number().openapi({ description: "Σ payments recorded against this year" }),
    note: z.string().nullable(),
    created_at: z.string(),
    updated_at: z.string(),
  })
  .openapi("PosZakatAssessment");

export const PosZakatPayment = z
  .object({
    id: z.string().uuid(),
    assessment_id: z.string().uuid().nullable(),
    amount: z.number(),
    paid_at: z.string(),
    channel,
    recipient: z.string().nullable(),
    note: z.string().nullable(),
    created_at: z.string(),
  })
  .openapi("PosZakatPayment");

export const PosZakatOverview = z
  .object({
    today: z.string().openapi({ description: "Today in Algeria (YYYY-MM-DD)" }),
    settings: PosZakatSettings,
    defaults: PosZakatDefaults,
    figures: PosZakatFigures,
    days_left: z.number().int().nullable().openapi({ description: "Days until hawl_date (≤ 0 = due now); null without a date" }),
    assessments: z.array(PosZakatAssessment),
    payments: z.array(PosZakatPayment),
  })
  .openapi("PosZakatOverview");

export const PosZakatSettingsResponse = z.object({ settings: PosZakatSettings }).openapi("PosZakatSettingsResponse");

export const posZakatAssessmentBody = z
  .object({
    hawl_date: day,
    calendar,
    valuation,
    inventory_value: money,
    cash: money,
    wallet: money,
    receivables: money,
    other_assets: money,
    debts: money,
    gold_price: z.number().positive().max(10_000_000),
    note: z.string().trim().max(1000).nullable().optional(),
  })
  .openapi("PosZakatAssessmentBody");

export const PosZakatAssessmentResponse = z
  .object({
    assessment: PosZakatAssessment,
    settings: PosZakatSettings.openapi({ description: "Moved to the next zakat date when this year was the current one" }),
  })
  .openapi("PosZakatAssessmentResponse");

export const posZakatPaymentBody = z
  .object({
    amount: z.number().positive().max(99_999_999_999),
    paid_at: z.string().refine((v) => !Number.isNaN(Date.parse(v)), "Invalid date").openapi({ example: "2026-12-05" }),
    channel,
    recipient: z.string().trim().max(120).nullable().optional(),
    note: z.string().trim().max(1000).nullable().optional(),
    assessment_id: z.string().uuid().nullable().optional(),
  })
  .openapi("PosZakatPaymentBody");

export const PosZakatPaymentResponse = z.object({ payment: PosZakatPayment }).openapi("PosZakatPaymentResponse");
