import { posDirectPurchaseItems, posDirectPurchases, posPurchaseOrderItems, posPurchaseOrders, posPurchasePriceHistory, posSupplierCredits, posSupplierPayments, posSuppliers } from "../db/schema";
import { rowSchema, z } from "../openapi";

const optText = z.string().trim().max(500).nullish();
const optDate = z.string().datetime({ offset: true }).or(z.string().regex(/^\d{4}-\d{2}-\d{2}$/)).nullish();
const positive = z.number().positive().max(999_999_999);
const qty = z.number().positive().max(999_999_999);

// ─── Suppliers ──────────────────────────────────────────────────────
export const posSupplierBody = z
  .object({
    name: z.string().trim().min(1, "Name is required").max(200),
    contact_name: optText,
    email: z.string().trim().email("Invalid email address").nullish().or(z.literal("")),
    phone: z.string().trim().min(1, "Phone number is required").max(40),
    address: optText,
    tax_id: optText,
    category: optText,
    payment_terms: optText,
    delivery_schedule: optText,
    communication_channel: optText,
    status: z.enum(["active", "inactive"]).default("active"),
    logo_url: z.string().url().nullish().or(z.literal("")),
    contract_start_date: optDate,
    contract_end_date: optDate,
    monthly_supply_quota: z.number().min(0).nullish(),
    quality_rating: z.number().int().min(1).max(5).nullish(),
    notes: z.string().max(2000).nullish(),
  })
  .openapi("PosSupplierBody");
export const posSupplierPatch = posSupplierBody.partial().openapi("PosSupplierPatch");

// ─── Payments / credits ─────────────────────────────────────────────
export const posSupplierPaymentBody = z
  .object({ amount: positive, notes: z.string().max(1000).nullish() })
  .openapi("PosSupplierPaymentBody");
export const posSupplierCreditBody = z
  .object({ amount: positive, reason: z.string().trim().min(1, "Reason is required").max(1000) })
  .openapi("PosSupplierCreditBody");

// ─── Purchase orders ────────────────────────────────────────────────
const poLine = z.object({ product_id: z.string().uuid(), quantity: qty, cost_price: z.number().min(0).max(999_999_999) });
const poBase = z.object({
  supplier_id: z.string().uuid(),
  expected_delivery_date: optDate,
  notes: z.string().max(2000).nullish(),
  items: z.array(poLine).min(1, "Order must have at least one item.").max(500),
});
// `receive_now` books the whole order as delivered in the same transaction; `payment` (only with
// receive_now) settles part/all of it. partial needs 0 < amount <= total (checked in the route + SQL).
export const posPurchaseOrderBody = poBase
  .extend({
    receive_now: z.boolean().optional(),
    payment: z.object({ mode: z.enum(["full", "partial", "credit"]), amount: positive.optional() }).optional(),
  })
  .openapi("PosPurchaseOrderBody");
export const posPurchaseOrderUpdateBody = poBase
  .omit({ supplier_id: true })
  .openapi("PosPurchaseOrderUpdateBody");
export const posReceiveBody = z
  .object({
    items: z.array(z.object({ item_id: z.string().uuid(), received_now: z.number().positive().max(999_999_999) })).min(1).max(500),
  })
  .openapi("PosReceiveBody");

// ─── Direct purchases ───────────────────────────────────────────────
export const posDirectPurchaseBody = z
  .object({
    vendor_name: z.string().trim().max(200).nullish(),
    notes: z.string().max(2000).nullish(),
    items: z
      .array(poLine.extend({ update_product: z.boolean().default(false) }))
      .min(1, "Purchase must have at least one item.")
      .max(500),
  })
  .openapi("PosDirectPurchaseBody");

// ─── Queries ────────────────────────────────────────────────────────
export const posSupplierListQuery = z.object({ q: z.string().max(100).optional(), status: z.enum(["active", "inactive"]).optional() });
export const posProductOptionsQuery = z.object({
  q: z.string().max(100).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});

// ─── Responses ──────────────────────────────────────────────────────
export const PosSupplierRow = rowSchema(posSuppliers, "PosSupplier");
export const PosSupplierPaymentRow = rowSchema(posSupplierPayments, "PosSupplierPayment");
export const PosSupplierCreditRow = rowSchema(posSupplierCredits, "PosSupplierCredit");
export const PosPurchaseOrderItemRow = rowSchema(posPurchaseOrderItems, "PosPurchaseOrderItem");
export const PosPurchaseOrderRow = rowSchema(posPurchaseOrders, "PosPurchaseOrder");
export const PosPurchaseOrderFull = PosPurchaseOrderRow.extend({ items: z.array(PosPurchaseOrderItemRow) }).openapi("PosPurchaseOrderFull");
export const PosDirectPurchaseItemRow = rowSchema(posDirectPurchaseItems, "PosDirectPurchaseItem");
export const PosDirectPurchaseFull = rowSchema(posDirectPurchases, "PosDirectPurchase")
  .extend({ items: z.array(PosDirectPurchaseItemRow) })
  .openapi("PosDirectPurchaseFull");
export const PosPriceHistoryRow = rowSchema(posPurchasePriceHistory, "PosPurchasePriceHistory");

export const PosSupplierListResponse = z.object({ suppliers: z.array(PosSupplierRow) }).openapi("PosSupplierList");
export const PosSupplierResponse = z.object({ supplier: PosSupplierRow }).openapi("PosSupplierResponse");
export const PosSupplierDetailResponse = z
  .object({
    supplier: PosSupplierRow.extend({
      purchase_orders: z.array(PosPurchaseOrderFull),
      payments: z.array(PosSupplierPaymentRow),
      credits: z.array(PosSupplierCreditRow),
    }),
  })
  .openapi("PosSupplierDetail");
export const PosPaymentResponse = z
  .object({ payment: PosSupplierPaymentRow, balance: z.number() })
  .openapi("PosSupplierPaymentResponse");
export const PosCreditResponse = z
  .object({ credit: PosSupplierCreditRow, balance: z.number() })
  .openapi("PosSupplierCreditResponse");
export const PosPurchaseOrderResponse = z.object({ purchase_order: PosPurchaseOrderFull }).openapi("PosPurchaseOrderResponse");
export const PosDirectPurchaseListResponse = z
  .object({ purchases: z.array(PosDirectPurchaseFull) })
  .openapi("PosDirectPurchaseList");
export const PosDirectPurchaseResponse = z.object({ purchase: PosDirectPurchaseFull }).openapi("PosDirectPurchaseResponse");
export const PosPriceHistoryResponse = z.object({ history: z.array(PosPriceHistoryRow) }).openapi("PosPriceHistoryResponse");
export const PosProductOption = z
  .object({
    id: z.string(),
    title: z.string(),
    barcode: z.string(),
    stock: z.number(),
    cost_price: z.number().nullable(),
    price: z.number(),
    pos_price: z.number().nullable(),
    sale_unit: z.string(),
    image: z.string(),
  })
  .openapi("PosProductOption");
export const PosProductOptionsResponse = z.object({ products: z.array(PosProductOption) }).openapi("PosProductOptions");

// ─── Purchase screen: scan / search / usual products ────────────────
export const PosPurchaseProduct = z
  .object({
    id: z.string(),
    title: z.string(),
    image_url: z.string().nullable(),
    barcode: z.string(),
    stock: z.number(),
    min_stock: z.number().nullable(),
    sale_unit: z.string(),
    cost_price: z.number().nullable(),
    pos_price: z.number().nullable(),
    last_cost_from_supplier: z.number().nullable(),
    last_bought_at: z.string().nullable(),
  })
  .openapi("PosPurchaseProduct");
export const PosPurchaseLibraryHit = z
  .object({
    id: z.string(),
    name: z.string(),
    name_ar: z.string(),
    name_fr: z.string(),
    barcode: z.string(),
    brand: z.string(),
    category: z.string(),
    unit: z.string(),
    image_url: z.string().nullable(),
  })
  .openapi("PosPurchaseLibraryHit");
export const PosPurchaseLookupResponse = z
  .union([
    z.object({ kind: z.literal("product"), product: PosPurchaseProduct }),
    z.object({ kind: z.literal("library"), library: PosPurchaseLibraryHit }),
    z.object({ kind: z.literal("none"), code: z.string() }),
  ])
  .openapi("PosPurchaseLookup");
export const posPurchaseLookupQuery = z.object({ supplier_id: z.string().uuid().optional() });
export const posPurchaseProductsQuery = z.object({
  q: z.string().max(100).optional(),
  supplier_id: z.string().uuid().optional(),
  source: z.enum(["all", "mine", "library", "low"]).default("all"),
  limit: z.coerce.number().int().min(1).max(100).default(30),
});
export const PosPurchaseProductsResponse = z
  .object({ products: z.array(PosPurchaseProduct), library: z.array(PosPurchaseLibraryHit) })
  .openapi("PosPurchaseProducts");
export const posUsualProductsQuery = z.object({ limit: z.coerce.number().int().min(1).max(100).default(30) });
export const PosUsualProductsResponse = z
  .object({ products: z.array(PosPurchaseProduct.extend({ times: z.number(), last_qty: z.number() })) })
  .openapi("PosUsualProducts");
