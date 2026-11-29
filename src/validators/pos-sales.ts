// Blink POS sales — request/response schemas (routes/pos/sales).
import { z } from "../openapi";

const paymentType = z.enum(["cash", "card", "credit"]);

export const posCompleteSaleSchema = z
  .object({
    items: z
      .array(
        z.object({
          product_id: z.string().uuid(),
          quantity: z.number().positive().finite().openapi({ description: "Fractional for goods sold by weight (3 decimals)" }),
        })
      )
      .min(1, "Cart is empty")
      .max(500)
      .openapi({ description: "Ids + quantities only: every price is read from the store's catalog inside the transaction" }),
    payment_type: paymentType,
    customer_id: z.string().uuid().optional().openapi({ description: "Required for credit sales" }),
    amount_paid: z.number().nonnegative().finite().optional().openapi({
      description: "Credit: the deposit (default 0). Cash/card: the cash tendered, used only to compute change",
    }),
    discount: z.number().nonnegative().finite().optional(),
    due_date: z.string().optional().openapi({ description: "YYYY-MM-DD, credit sales with an unpaid part" }),
  })
  .openapi("PosCompleteSaleBody");

export const PosSaleItemSchema = z
  .object({
    id: z.string().uuid(),
    product_id: z.string().uuid().nullable(),
    product_title: z.string(),
    unit: z.string().openapi({ description: "Sale unit of the product (each when the product was deleted)" }),
    quantity: z.number(),
    price: z.number().openapi({ description: "Unit price charged" }),
    discount: z.number(),
    unit_cost: z.number().nullable().openapi({ description: "Hidden (null) from cashiers" }),
  })
  .openapi("PosSaleItem");

export const PosSaleSchema = z
  .object({
    id: z.string().uuid(),
    receipt_no: z.string(),
    sale_date: z.string(),
    total_amount: z.number().openapi({ description: "Before discount" }),
    discount: z.number(),
    final_amount: z.number().openapi({ description: "total_amount - discount" }),
    payment_type: paymentType,
    amount_paid: z.number(),
    debt: z.number().openapi({ description: "final_amount - amount_paid (credit sales)" }),
    due_date: z.string().nullable(),
    customer_id: z.string().uuid().nullable(),
    customer: z.object({ id: z.string().uuid(), name: z.string(), phone: z.string().nullable() }).nullable(),
    staff_id: z.string().uuid().nullable(),
    staff_name: z.string().nullable().openapi({ description: "null = the store owner rang it up" }),
    items: z.array(PosSaleItemSchema),
  })
  .openapi("PosSale");

export const PosSaleStoreSchema = z
  .object({
    name: z.string(),
    logo: z.string().nullable(),
    phone: z.string().nullable(),
    pos_settings: z.record(z.string(), z.unknown()),
  })
  .openapi("PosSaleStore");

export const PosSaleDetailResponse = z
  .object({ sale: PosSaleSchema, store: PosSaleStoreSchema })
  .openapi("PosSaleDetailResponse");

export const PosCompleteSaleResponse = z
  .object({
    sale: PosSaleSchema,
    store: PosSaleStoreSchema,
    change: z.number().openapi({ description: "Cash to hand back (display only, never stored)" }),
  })
  .openapi("PosCompleteSaleResponse");

export const PosSaleError = z
  .object({ error: z.string(), code: z.string().optional() })
  .openapi("PosSaleError");

export const posListSalesSchema = z.object({
  from: z.string().optional().openapi({ description: "ISO date/time, inclusive (sale_date >= from)" }),
  to: z.string().optional().openapi({ description: "ISO date/time, exclusive (sale_date < to)" }),
  customer_id: z.string().uuid().optional(),
  staff_id: z.string().uuid().optional(),
  payment_type: paymentType.optional(),
  limit: z.coerce.number().int().min(1).max(1000).default(200),
  offset: z.coerce.number().int().min(0).default(0),
});

export const PosSaleListResponse = z
  .object({
    sales: z.array(PosSaleSchema),
    total: z.number().int().openapi({ description: "Matching sales (ignoring limit/offset)" }),
  })
  .openapi("PosSaleListResponse");
