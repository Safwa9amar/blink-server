// Blink POS sales — request/response schemas (routes/pos/sales).
import { z } from "../openapi";

const paymentType = z.enum(["cash", "card", "credit"]);

export const posCompleteSaleSchema = z
  .object({
    items: z
      .array(
        z
          .object({
            product_id: z.string().uuid().optional().openapi({ description: "A catalog product (XOR pack_id)" }),
            pack_id: z.string().uuid().optional().openapi({ description: "A sellable pack (XOR product_id): sold whole, priced server-side like online orders" }),
            quantity: z
              .number()
              .positive()
              .finite()
              .openapi({ description: "Fractional for goods sold by weight (3 decimals); a whole number for packs" }),
          })
          .refine((l) => (l.product_id === undefined) !== (l.pack_id === undefined), {
            message: "A line needs exactly one of product_id or pack_id",
          })
          .refine((l) => l.pack_id === undefined || Number.isInteger(l.quantity), { message: "Packs are sold whole" })
      )
      .min(1, "Cart is empty")
      .max(500)
      .openapi({ description: "Ids + quantities only: every price (products and packs) is read server-side inside the transaction" }),
    payment_type: paymentType,
    customer_id: z.string().uuid().optional().openapi({ description: "Required for credit sales" }),
    amount_paid: z.number().nonnegative().finite().optional().openapi({
      description: "Credit: the deposit (default 0). Cash/card: the cash tendered, used only to compute change",
    }),
    discount: z.number().nonnegative().finite().optional(),
    due_date: z.string().optional().openapi({ description: "YYYY-MM-DD, credit sales with an unpaid part" }),
  })
  .openapi("PosCompleteSaleBody");

export const PosSalePackItemSchema = z
  .object({
    product_id: z.string().uuid().nullable(),
    name: z.string(),
    quantity: z.number().openapi({ description: "Charged units in ONE pack" }),
    free_qty: z.number().openapi({ description: "Free (buy-X-get-Y) units in ONE pack" }),
  })
  .openapi("PosSalePackItem");

export const PosSaleItemSchema = z
  .object({
    id: z.string().uuid(),
    product_id: z.string().uuid().nullable(),
    pack_id: z.string().uuid().nullable().openapi({ description: "Set on pack lines (null if the pack was deleted since); product_id is null then" }),
    pack_items: z.array(PosSalePackItemSchema).nullable().openapi({ description: "Contents snapshot of ONE pack; null on product lines" }),
    product_title: z.string(),
    unit: z.string().openapi({ description: "Sale unit of the product (each when the product was deleted)" }),
    quantity: z.number(),
    price: z.number().openapi({ description: "Unit price charged" }),
    discount: z.number(),
    unit_cost: z.number().nullable().openapi({ description: "Hidden (null) from cashiers" }),
  })
  .openapi("PosSaleItem");

export const POS_CANCEL_REASONS = ["mistake", "customer_return", "wrong_items", "duplicate", "other"] as const;

/** Cancel / refund audit fields shared by every sale view (null while the sale stands). */
export const cancellationShape = {
  cancelled_at: z.string().nullable().openapi({ description: "Set when the sale was cancelled / refunded; cancelled sales are excluded from every revenue and stat figure" }),
  cancelled_by_name: z.string().nullable().openapi({ description: "Who cancelled it (staff or owner name, snapshot)" }),
  cancel_reason: z.enum(POS_CANCEL_REASONS).nullable(),
  cancel_note: z.string().nullable(),
  refund_cash: z.number().nullable().openapi({ description: "Cash the shop hands back (amount paid + debt the customer had already settled)" }),
  refund_credit: z.number().nullable().openapi({ description: "Debt removed from the customer's balance" }),
};

export const posCancelSaleSchema = z
  .object({
    reason: z.enum(POS_CANCEL_REASONS),
    note: z.string().trim().max(300).optional(),
  })
  .openapi("PosCancelSaleBody");

export const PosCancelSaleResponse = z
  .object({
    sale_id: z.string().uuid(),
    receipt_no: z.string(),
    restocked_items: z.number().int().openapi({ description: "Sale lines whose stock went back" }),
    refund_cash: z.number(),
    refund_credit: z.number(),
  })
  .openapi("PosCancelSaleResponse");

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
    ...cancellationShape,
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
    warnings: z
      .array(z.object({ product_id: z.string(), title: z.string().nullable(), stock_after: z.number() }))
      .openapi({ description: "Products this sale pushed below zero (oversold). The sale is saved; the till shows a warning" }),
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
  status: z.enum(["all", "active", "cancelled"]).default("all").openapi({ description: "Cancelled sales stay in the list (flagged) unless filtered out" }),
  limit: z.coerce.number().int().min(1).max(1000).default(200),
  offset: z.coerce.number().int().min(0).default(0),
});

export const PosSaleListResponse = z
  .object({
    sales: z.array(PosSaleSchema),
    total: z.number().int().openapi({ description: "Matching sales (ignoring limit/offset)" }),
  })
  .openapi("PosSaleListResponse");

export const PosSellablePackSchema = z
  .object({
    id: z.string().uuid(),
    name: z.string(),
    description: z.string().nullable(),
    image: z.string().nullable(),
    price: z.number().openapi({ description: "What one pack costs (same as the online price)" }),
    original_price: z.number(),
    savings: z.number(),
    discount_percent: z.number(),
    item_count: z.number().int(),
    max_sellable: z.number().int().openapi({ description: "Packs the current stock can cover (0 = out of stock)" }),
    items: z.array(
      z.object({
        product_id: z.string().uuid(),
        name: z.string(),
        image: z.string().nullable(),
        unit_price: z.number(),
        quantity: z.number().int(),
        free_qty: z.number().int(),
        stock: z.number(),
      })
    ),
  })
  .openapi("PosSellablePack");

export const PosSellablePacksResponse = z.object({ packs: z.array(PosSellablePackSchema) }).openapi("PosSellablePacksResponse");
