// Blink POS — repairs request/response schemas (routes/pos/repairs). Rules: src/lib/pos-repairs.ts.
import {
  posPartPurchaseItems,
  posPartPurchases,
  posRepairJobs,
  posRepairParts,
  posRepairPayments,
  posRepairStatusEvents,
} from "../db/schema/pos";
import { rowSchema, z } from "../openapi";

const money = z.number().nonnegative().finite();
const text190 = z.string().trim().max(190);
/** Optional text; empty -> null. */
const optText = text190.nullish().transform((v) => (v ? v : null));
const method = z.enum(["cash", "card"]);

// ─── Requests ────────────────────────────────────────────────────────
export const repairIntakeSchema = z
  .object({
    customer_id: z.string().uuid().optional(),
    customer_name: z.string().trim().max(190).optional(),
    customer_phone: z.string().trim().max(190).optional(),
    device_model: z.string().trim().min(1, "Device model is required").max(190),
    imei: optText,
    reported_problem: z.string().trim().min(1, "Describe the problem").max(190),
    device_condition: z.string().trim().max(2000).nullish().transform((v) => v || null),
    accessories: optText,
    passcode: optText,
    notes: optText,
    estimated_cost: money.nullish(),
    labor_cost: money.optional(),
    box_number: z.number().int().nonnegative().nullish(),
    warranty_days: z.number().int().min(0).max(3650).default(0),
    deposit: money.default(0),
    deposit_method: method.default("cash"),
  })
  .refine((v) => v.customer_id || (v.customer_name && v.customer_phone), {
    message: "Pick a customer or enter a name and phone number.",
    path: ["customer_name"],
  })
  .openapi("PosRepairIntakeBody");

export const repairUpdateSchema = z
  .object({
    device_model: z.string().trim().min(1, "Device model is required").max(190),
    imei: optText,
    reported_problem: z.string().trim().min(1, "Describe the problem").max(190),
    device_condition: z.string().trim().max(2000).nullish().transform((v) => v || null),
    accessories: optText,
    passcode: optText,
    notes: optText,
    estimated_cost: money.nullish(),
    labor_cost: money,
    discount: money,
    box_number: z.number().int().nonnegative().nullish(),
    warranty_days: z.number().int().min(0).max(3650),
  })
  .openapi("PosRepairUpdateBody");

export const repairStatusSchema = z
  .object({ status: z.string().describe("One of SETTABLE_STATUSES"), note: z.string().max(500).optional() })
  .openapi("PosRepairStatusBody");

export const repairNoteSchema = z.object({ note: z.string().max(500) }).openapi("PosRepairNoteBody");

export const repairPartSchema = z
  .discriminatedUnion("source", [
    z.object({
      source: z.literal("inventory"),
      product_id: z.string().uuid(),
      quantity: z.number().positive().finite(),
      unit_price: money.optional(),
    }),
    z.object({
      source: z.literal("manual"),
      description: z.string().trim().min(1, "Describe the part").max(190),
      quantity: z.number().positive().finite(),
      unit_cost: money,
      unit_price: money,
    }),
  ])
  .openapi("PosRepairPartBody");

export const repairDepositSchema = z
  .object({ amount: z.number().positive("Enter an amount").finite(), method })
  .openapi("PosRepairDepositBody");

export const repairCollectSchema = z
  .object({
    /** Taken at the counter now. Anything left goes on the customer's account. */
    amount_now: money,
    method,
    due_date: z.string().optional().describe("YYYY-MM-DD; default 30 days"),
    /**
     * Guard for replayed (offline) collections: refuse with 409 `repair_credit_exceeded` when more than this
     * would be left on the customer's account. Omit for no guard.
     */
    max_credit: z.number().nonnegative().finite().optional().describe("Refuse (409) if more than this would go on the customer's account"),
  })
  .openapi("PosRepairCollectBody");

export const repairWarrantySchema = z.object({ problem: z.string().max(500) }).openapi("PosRepairWarrantyBody");

export const repairStatsQuery = z.object({
  from: z.string().describe("ISO instant"),
  to: z.string().describe("ISO instant"),
  tz_offset_minutes: z.coerce.number().int().min(-720).max(840).default(0).describe("Minutes east of UTC, for day buckets"),
});

export const partPurchaseSchema = z
  .object({
    supplier_id: z.string().uuid().optional(),
    new_store_name: z.string().trim().max(190).optional(),
    new_store_phone: z.string().trim().max(190).optional(),
    receipt_number: z.string().trim().max(190).nullish().transform((v) => v || null),
    purchase_date: z.string().optional().describe("YYYY-MM-DD"),
    amount_paid: money,
    notes: z.string().trim().max(190).nullish().transform((v) => v || null),
    items: z
      .array(
        z.object({
          description: z.string().trim().min(1, "Every item needs a description").max(190),
          quantity: z.number().positive("Quantity must be positive").finite(),
          unit_cost: money,
          /** Fit this item to an open repair job straight away. */
          repair_job_id: z.string().uuid().optional(),
          /** What to charge the customer for it; defaults to the cost. */
          unit_price: money.optional(),
        })
      )
      .min(1, "Add at least one item")
      .max(200),
    /** `data:image/(jpeg|png|webp);base64,…`, at most 3 MB decoded. */
    image: z.string().optional(),
    scan_data: z.unknown().optional(),
  })
  .refine((v) => v.supplier_id || v.new_store_name, { message: "Pick the store or enter its name.", path: ["supplier_id"] })
  .openapi("PosPartPurchaseBody");

export const assignItemSchema = z
  .object({ job_id: z.string().uuid(), unit_price: money })
  .openapi("PosPartPurchaseAssignBody");

export const scanReceiptSchema = z.object({ image: z.string() }).openapi("PosReceiptScanBody");

// ─── Responses ───────────────────────────────────────────────────────
const jobRow = rowSchema(posRepairJobs, "PosRepairJobRow");
const partRow = rowSchema(posRepairParts, "PosRepairPartRow");
const paymentRow = rowSchema(posRepairPayments, "PosRepairPaymentRow");
const eventRow = rowSchema(posRepairStatusEvents, "PosRepairEventRow");
const customerBrief = z
  .object({ id: z.string(), name: z.string(), phone: z.string().nullable(), balance: z.number(), credit_limit: z.number().nullable() })
  .openapi("PosRepairCustomer");

export const RepairListResponse = z
  .object({
    jobs: z.array(
      jobRow.omit({ passcode: true }).extend({
        parts: z.array(z.object({ quantity: z.number(), unit_cost: z.number(), unit_price: z.number() })),
        payments: z.array(z.object({ kind: z.enum(["deposit", "payment", "refund"]), amount: z.number() })),
      })
    ),
  })
  .openapi("PosRepairListResponse");

export const RepairDetailResponse = z
  .object({
    job: jobRow.extend({
      customer: customerBrief.nullable(),
      events: z.array(eventRow.extend({ by_name: z.string().nullable() })),
      parts: z.array(
        partRow.extend({
          source_purchase: z
            .object({ purchase_id: z.string(), receipt_number: z.string().nullable(), supplier_name: z.string().nullable() })
            .nullable(),
        })
      ),
      payments: z.array(paymentRow.extend({ cashier_name: z.string().nullable() })),
      warranty_of: z.object({ id: z.string(), ticket_number: z.number() }).nullable(),
      warranty_returns: z.array(z.object({ id: z.string(), ticket_number: z.number(), status: z.string(), created_at: z.string() })),
    }),
  })
  .openapi("PosRepairDetailResponse");

export const RepairOptionsResponse = z
  .object({
    customers: z.array(customerBrief),
    products: z.array(
      z.object({ id: z.string(), title: z.string(), price: z.number(), stock: z.number(), last_cost: z.number() })
    ),
  })
  .openapi("PosRepairOptionsResponse");

export const RepairJobIdResponse = z.object({ job_id: z.string() }).openapi("PosRepairJobId");
export const RepairCreditExceededResponse = z
  .object({ error: z.string(), code: z.literal("repair_credit_exceeded"), would_credit: z.number(), max_credit: z.number() })
  .openapi("PosRepairCreditExceeded");

export const RepairCollectResponse = z.object({ credit: z.number(), refund: z.number() }).openapi("PosRepairCollectResponse");

export const RepairStatsResponse = z
  .object({
    received: z.number(),
    collected: z.number(),
    cancelled: z.number(),
    warranty_returns: z.number(),
    revenue: z.number(),
    parts_cost: z.number(),
    profit: z.number(),
    average_ticket: z.number(),
    cash_taken: z.number(),
    card_taken: z.number(),
    credit_given: z.number(),
    median_turnaround_days: z.number().nullable(),
    series: z.array(z.object({ key: z.string(), received: z.number(), collected: z.number(), revenue: z.number(), profit: z.number() })),
    series_unit: z.enum(["day", "month"]),
    top_devices: z.array(z.object({ model: z.string(), count: z.number(), revenue: z.number() })),
    open_by_status: z.array(z.object({ status: z.string(), count: z.number() })),
    open_count: z.number(),
    open_balance_due: z.number(),
    stale_pickups: z.number(),
    oldest_open_days: z.number().nullable(),
  })
  .openapi("PosRepairStatsResponse");

const purchaseRow = rowSchema(posPartPurchases, "PosPartPurchaseRow");
const purchaseItemRow = rowSchema(posPartPurchaseItems, "PosPartPurchaseItemRow");

export const PartPurchaseListResponse = z
  .object({
    purchases: z.array(
      purchaseRow.extend({
        supplier: z.object({ id: z.string(), name: z.string(), balance: z.number() }).nullable(),
        items: z.array(
          purchaseItemRow.extend({
            repair_part: z
              .object({
                id: z.string(),
                unit_price: z.number(),
                job: z.object({ id: z.string(), ticket_number: z.number(), device_model: z.string() }),
              })
              .nullable(),
          })
        ),
        has_image: z.boolean(),
        created_by_name: z.string().nullable(),
      })
    ),
    stores: z.array(z.object({ id: z.string(), name: z.string(), phone: z.string(), balance: z.number() })),
    open_jobs: z.array(z.object({ id: z.string(), ticket_number: z.number(), device_model: z.string(), customer_name: z.string() })),
  })
  .openapi("PosPartPurchaseListResponse");

export const PartPurchaseCreatedResponse = z
  .object({ purchase_id: z.string(), supplier_id: z.string() })
  .openapi("PosPartPurchaseCreated");
export const ReceiptImageResponse = z.object({ data_url: z.string() }).openapi("PosReceiptImage");

export const ReceiptScanResponse = z
  .object({
    scan: z.object({
      is_receipt: z.boolean(),
      store_name: z.string().nullable(),
      store_phone: z.string().nullable(),
      receipt_number: z.string().nullable(),
      date: z.string().nullable(),
      items: z.array(z.object({ description: z.string(), quantity: z.number(), unit_price: z.number() })),
      total: z.number().nullable(),
      amount_paid: z.number().nullable(),
    }),
  })
  .openapi("PosReceiptScanResponse");
