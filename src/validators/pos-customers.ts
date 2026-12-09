// Blink POS customers & debts — request/response schemas (/pos/customers/*).
import { z } from "../openapi";
import { cancellationShape } from "./pos-sales";

const money = z.coerce.number().finite();
const optText = (max: number) => z.string().trim().max(max).nullish();

// ─── Customer ────────────────────────────────────────────────────────
export const PosCustomer = z
  .object({
    id: z.string(),
    name: z.string(),
    phone: z.string().nullable(),
    email: z.string().nullable(),
    address: z.string().nullable(),
    nif: z.string().nullable().describe("Tax id (NIF)"),
    nis: z.string().nullable().describe("Statistics id (NIS)"),
    rc: z.string().nullable().describe("Trade register (RC)"),
    ai: z.string().nullable().describe("Tax article (AI)"),
    balance: z.number().describe("What the customer owes the shop (negative = in credit)"),
    credit_limit: z.number().nullable().describe("null = no limit; 0 = no credit at all"),
    last_reminded_at: z.string().nullable(),
    blink_user_id: z.string().nullable().describe("Blink account matched by phone, when exactly one exists"),
    created_at: z.string(),
    updated_at: z.string(),
  })
  .openapi("PosCustomer");

export const posCustomerBodySchema = z
  .object({
    name: z.string().trim().min(1, "Name is required").max(190),
    phone: optText(40),
    email: z.union([z.string().trim().email("Invalid email").max(190), z.literal("")]).nullish(),
    address: optText(300),
    nif: optText(40),
    nis: optText(40),
    rc: optText(40),
    ai: optText(40),
    credit_limit: z.number().nonnegative("Credit limit cannot be negative").finite().nullish(),
  })
  .openapi("PosCustomerBody");

export const posCustomerPatchSchema = posCustomerBodySchema.partial().openapi("PosCustomerPatchBody");

export const posCustomerListQuery = z.object({
  q: z.string().trim().optional().openapi({ description: "Name, phone or email contains" }),
});

export const PosCustomerListResponse = z
  .object({ customers: z.array(PosCustomer), total_debt: z.number().describe("Sum of positive balances") })
  .openapi("PosCustomerListResponse");

export const PosCustomerResponse = z.object({ customer: PosCustomer }).openapi("PosCustomerResponse");

// ─── Detail ──────────────────────────────────────────────────────────
export const PosCustomerSaleItem = z
  .object({
    id: z.string(),
    product_id: z.string().nullable(),
    product_title: z.string(),
    unit: z.string().describe("Sale unit of the product (each, kg…) — 'each' once the product is deleted"),
    quantity: z.number(),
    price: z.number(),
    discount: z.number(),
  })
  .openapi("PosCustomerSaleItem");

export const PosCustomerSale = z
  .object({
    id: z.string(),
    receipt_no: z.string(),
    sale_date: z.string(),
    payment_type: z.enum(["cash", "card", "credit"]),
    total_amount: z.number().describe("Before the discount"),
    discount: z.number(),
    amount_paid: z.number(),
    due_date: z.string().nullable(),
    customer_name: z.string().nullable(),
    ...cancellationShape,
    items: z.array(PosCustomerSaleItem),
  })
  .openapi("PosCustomerSale");

export const PosCustomerPayment = z
  .object({
    id: z.string(),
    amount: z.number(),
    payment_date: z.string(),
    notes: z.string().nullable(),
    kind: z.enum(["payment", "write_off"]),
    voided_at: z.string().nullable(),
    void_reason: z.string().nullable(),
    recorded_by: z.string().nullable().describe("Staff member (or the owner) who took the entry"),
    voided_by: z.string().nullable(),
  })
  .openapi("PosCustomerPayment");

export const PosCustomerRepair = z
  .object({
    id: z.string(),
    ticket_number: z.number().int(),
    device_model: z.string(),
    status: z.string(),
    final_cost: z.number().nullable(),
    credit_amount: z.number().describe("Left on the customer's account at collection"),
    collected_at: z.string().nullable(),
    due_date: z.string().nullable(),
    created_at: z.string(),
    updated_at: z.string(),
  })
  .openapi("PosCustomerRepair");

export const PosCustomerDetailResponse = z
  .object({
    customer: PosCustomer,
    sales: z.array(PosCustomerSale),
    payments: z.array(PosCustomerPayment),
    repair_jobs: z.array(PosCustomerRepair),
    shop_name: z.string().nullable(),
  })
  .openapi("PosCustomerDetailResponse");

// ─── Payments / write-off / void ─────────────────────────────────────
export const posCustomerPaymentBodySchema = z
  .object({ amount: money.positive("Payment amount must be positive"), notes: z.string().trim().max(500).nullish() })
  .openapi("PosCustomerPaymentBody");

export const posCustomerWriteOffBodySchema = z
  .object({
    amount: money.positive("The amount must be positive"),
    reason: z.string().trim().min(1, "Give a reason for the write-off.").max(190),
  })
  .openapi("PosCustomerWriteOffBody");

export const posCustomerVoidBodySchema = z
  .object({ reason: z.string().trim().min(1, "Give a reason for voiding this entry.").max(190) })
  .openapi("PosCustomerVoidBody");

export const posCustomerRemindSmsBodySchema = z
  .object({ lang: z.enum(["ar", "fr", "en"]).optional().describe("Language of the SMS; Arabic when left out") })
  .openapi("PosCustomerRemindSmsBody");

export const PosCustomerRemindSmsResponse = z
  .object({ success: z.boolean(), last_reminded_at: z.string() })
  .openapi("PosCustomerRemindSmsResponse");

export const PosCustomerBalanceResponse = z
  .object({
    success: z.boolean(),
    customer_id: z.string(),
    balance: z.number().describe("The customer's balance after the change"),
    payment_id: z.string().nullable(),
  })
  .openapi("PosCustomerBalanceResponse");

// ─── Statement ───────────────────────────────────────────────────────
export const posStatementQuery = z.object({
  from: z.string().datetime({ offset: true }).optional(),
  to: z.string().datetime({ offset: true }).optional(),
});

export const PosStatementResponse = z
  .object({
    customer: PosCustomer,
    shop: z.object({
      name: z.string().nullable(),
      address: z.string().nullable(),
      phone: z.string().nullable(),
      email: z.string().nullable(),
      logo: z.string().nullable(),
    }),
    from: z.string().nullable(),
    to: z.string().nullable(),
    opening_balance: z.number(),
    closing_balance: z.number(),
    total_charges: z.number(),
    total_credits: z.number(),
    lines: z.array(
      z.object({
        id: z.string(),
        kind: z.enum(["sale", "repair", "payment", "write_off"]),
        date: z.string(),
        amount: z.number().describe("+ owed / - paid or forgiven"),
        ref: z.string().nullable(),
        balance: z.number(),
      })
    ),
  })
  .openapi("PosStatementResponse");

// ─── Debts ───────────────────────────────────────────────────────────
export const PosCustomerDebtRow = z
  .object({
    id: z.string(),
    name: z.string(),
    phone: z.string().nullable(),
    balance: z.number(),
    credit_limit: z.number().nullable(),
    overdue_amount: z.number(),
    oldest_age_days: z.number().int(),
    next_due_date: z.string().nullable(),
    last_payment_date: z.string().nullable(),
    last_reminded_at: z.string().nullable(),
  })
  .openapi("PosCustomerDebtRow");

export const PosSupplierDebtRow = z
  .object({
    id: z.string(),
    name: z.string(),
    phone: z.string().nullable(),
    balance: z.number(),
    last_payment_date: z.string().nullable(),
  })
  .openapi("PosSupplierDebtRow");

export const PosDebtsResponse = z
  .object({
    receivable: z.number(),
    overdue: z.number(),
    payable: z.number(),
    buckets: z.object({ current: z.number(), days31to60: z.number(), days61to90: z.number(), over90: z.number() }),
    customers: z.array(PosCustomerDebtRow),
    suppliers: z.array(PosSupplierDebtRow),
    shop_name: z.string().nullable(),
  })
  .openapi("PosDebtsResponse");
