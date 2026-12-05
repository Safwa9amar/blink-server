// /pos/invoice-scans — scan a supplier invoice into a purchase (src/lib/invoice-scan, spec in safwanPos
// docs/superpowers/specs/2026-12-05-pos-invoice-scan-design.md).
import { z } from "../openapi";

/** A page photo as a data URL: <= 3 MB decoded (~4.2 M base64 chars). parseImageDataUrl does the exact check. */
const pageUrl = z.string().min(30).max(4_300_000);
const isoDay = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD");
const money = z.number().min(0).max(999_999_999);

export const posCreateScanBody = z
  .object({ pages: z.array(pageUrl).min(1).max(5), source: z.enum(["upload", "camera"]) })
  .openapi("PosCreateInvoiceScanBody");
export const posPhoneScanBody = z.object({ pages: z.array(pageUrl).min(1).max(5) }).openapi("PosPhoneInvoiceScanBody");

export const posScanLineProduct = z
  .discriminatedUnion("type", [
    z.object({ type: z.literal("existing"), product_id: z.string().uuid() }),
    z.object({ type: z.literal("library"), library_id: z.string().uuid(), pos_price: z.number().positive().max(999_999_999).nullish() }),
    z.object({ type: z.literal("new"), title: z.string().trim().min(1).max(300), pos_price: z.number().positive().max(999_999_999).nullish() }),
  ])
  .openapi("PosInvoiceScanLineProduct");

export const posSaveScanBody = z
  .object({
    kind: z.enum(["supplier", "direct"]),
    supplier_id: z.string().uuid().optional(),
    new_supplier: z
      .object({
        name: z.string().trim().min(1).max(200),
        phone: z.string().trim().min(1).max(40),
        tax_id: z.string().trim().max(60).nullish(),
      })
      .optional(),
    vendor_name: z.string().trim().max(200).nullish(),
    invoice_number: z.string().trim().max(100).nullish(),
    invoice_date: isoDay.nullish(),
    payment: z.object({ mode: z.enum(["full", "partial", "credit"]), amount: z.number().positive().max(999_999_999).optional() }).optional(),
    force_duplicate: z.boolean().optional(),
    lines: z
      .array(
        z.object({
          line_id: z.string().max(40).nullish(),
          raw_name: z.string().max(500).nullish(),
          pack_size: z.number().positive().max(100_000).optional(),
          product: posScanLineProduct,
          quantity: z.number().positive().max(999_999_999),
          cost_price: money,
          update_cost: z.boolean(),
        })
      )
      .min(1)
      .max(300),
  })
  .superRefine((b, ctx) => {
    if (b.kind === "supplier" && !b.supplier_id && !b.new_supplier) {
      ctx.addIssue({ code: "custom", path: ["supplier_id"], message: "Choose a supplier or create one." });
    }
    if (b.kind === "supplier" && b.payment?.mode === "partial" && !b.payment.amount) {
      ctx.addIssue({ code: "custom", path: ["payment", "amount"], message: "A partial payment needs an amount." });
    }
  })
  .openapi("PosSaveInvoiceScanBody");

// ─── Responses ──────────────────────────────────────────────────────
const Box = z.object({ page: z.number().int(), x: z.number(), y: z.number(), w: z.number(), h: z.number() }).openapi("PosInvoiceScanBox");
const ProductSummary = z.object({
  id: z.string(),
  title: z.string(),
  image_url: z.string().nullable(),
  stock: z.number(),
  cost_price: z.number().nullable(),
  pos_price: z.number().nullable(),
  sale_unit: z.string().nullable(),
});
const LineMatch = z
  .object({
    status: z.enum(["matched", "check", "new"]),
    by: z.enum(["alias", "barcode", "search"]).nullable(),
    product: ProductSummary.nullable(),
    candidates: z.array(z.object({ id: z.string(), title: z.string(), image_url: z.string().nullable(), score: z.number() })),
    library: z.object({ id: z.string(), title: z.string(), image_url: z.string().nullable() }).nullable(),
  })
  .openapi("PosInvoiceScanLineMatch");

export const PosInvoiceScan = z
  .object({
    id: z.string(),
    status: z.enum(["ready", "failed", "saved", "discarded"]),
    error: z.string().nullable(),
    source: z.enum(["upload", "camera", "phone"]),
    created_at: z.string(),
    pages: z.array(z.object({ url: z.string(), width: z.number(), height: z.number() })),
    ocr_used: z.boolean(),
    kind_suggestion: z.enum(["supplier", "direct"]),
    header: z.object({
      supplier_name: z.string().nullable(),
      supplier_tax_id: z.string().nullable(),
      supplier_rc: z.string().nullable(),
      supplier_phone: z.string().nullable(),
      invoice_number: z.string().nullable(),
      invoice_date: z.string().nullable(),
      total_ht: z.number().nullable(),
      total_tva: z.number().nullable(),
      total_ttc: z.number().nullable(),
      tva_rate: z.number().nullable(),
      amount_paid: z.number().nullable(),
      boxes: z.object({ supplier: Box.optional(), invoice_number: Box.optional(), invoice_date: Box.optional(), totals: Box.optional() }),
    }),
    supplier_match: z
      .object({ supplier_id: z.string(), name: z.string(), phone: z.string().nullable(), balance: z.number(), by: z.enum(["tax_id", "phone", "name"]) })
      .nullable(),
    checks: z.object({
      lines_total: z.number(),
      lines_match_total: z.boolean().nullable(),
      duplicate: z
        .object({ kind: z.enum(["supplier", "direct"]), id: z.string(), invoice_number: z.string(), date: z.string() })
        .nullable(),
    }),
    lines: z.array(
      z.object({
        id: z.string(),
        raw_name: z.string(),
        quantity: z.number().nullable(),
        unit_price: z.number().nullable(),
        line_total: z.number().nullable(),
        pack_size: z.number(),
        unit_quantity: z.number().nullable(),
        unit_cost: z.number().nullable(),
        box: Box.nullable(),
        flags: z.array(z.enum(["qty_unsure", "price_unsure", "total_mismatch", "unreadable"])),
        match: LineMatch,
      })
    ),
  })
  .openapi("PosInvoiceScan");
export const PosInvoiceScanResponse = z.object({ scan: PosInvoiceScan }).openapi("PosInvoiceScanResponse");

export const PosSaveInvoiceScanResult = z
  .object({
    kind: z.enum(["supplier", "direct"]),
    purchase_id: z.string(),
    invoice_number: z.string().nullable(),
    products_restocked: z.number(),
    units_received: z.number(),
    products_created: z.number(),
    cost_updates: z.number(),
    supplier: z.object({ id: z.string(), name: z.string(), balance: z.number() }).nullable(),
  })
  .openapi("PosSaveInvoiceScanResult");
export const PosSaveInvoiceScanResponse = z.object({ result: PosSaveInvoiceScanResult }).openapi("PosSaveInvoiceScanResponse");

export const PosScanLinkResponse = z
  .object({ token: z.string(), url: z.string(), expires_at: z.string() })
  .openapi("PosScanLinkResponse");
export const PosScanLinkStatusResponse = z
  .object({ status: z.enum(["waiting", "ready", "failed", "expired"]), scan_id: z.string().nullable() })
  .openapi("PosScanLinkStatusResponse");
export const PosPhoneScanInfoResponse = z
  .object({ valid: z.boolean(), store_name: z.string().nullable(), expires_at: z.string().nullable() })
  .openapi("PosPhoneScanInfoResponse");

/** 409 duplicate_invoice carries the clashing purchase. */
export const PosInvoiceScanError = z
  .object({
    error: z.string(),
    code: z.string().optional(),
    scan_id: z.string().optional(),
    duplicate: z
      .object({ kind: z.enum(["supplier", "direct"]), id: z.string(), invoice_number: z.string(), date: z.string() })
      .optional(),
  })
  .openapi("PosInvoiceScanError");

export const posScanTokenParam = z.object({ token: z.string().min(16).max(200).openapi({ param: { name: "token", in: "path" } }) });
