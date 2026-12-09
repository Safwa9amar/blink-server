// Blink POS legal invoices — GET /pos/invoices schemas.
import { z } from "../openapi";

const Customer = z
  .object({
    name: z.string(),
    address: z.string().nullable(),
    phone: z.string().nullable(),
    nif: z.string().nullable(),
    nis: z.string().nullable(),
    rc: z.string().nullable(),
    ai: z.string().nullable(),
  })
  .openapi("PosInvoiceCustomer");

const Totals = z.object({ ht: z.number(), vat: z.number(), vat_rate: z.number(), ttc: z.number() }).openapi("PosInvoiceTotals");

export const PosInvoiceSaleSummary = z
  .object({
    receipt_no: z.string().nullable(),
    sale_date: z.string().nullable(),
    total_amount: z.number().nullable(),
    discount: z.number().nullable(),
    cancelled_at: z.string().nullable(),
  })
  .openapi("PosInvoiceSaleSummary");

export const PosInvoice = z
  .object({
    id: z.string(),
    sale_id: z.string(),
    number: z.string(),
    issued_at: z.string(),
    customer_id: z.string().nullable(),
    customer: Customer,
    payment_mode: z.enum(["cash", "card", "credit", "cheque", "transfer"]),
    stamp: z.number(),
    totals: Totals,
    note: z.string().nullable(),
    created_by_name: z.string().nullable(),
    updated_at: z.string(),
    sale: PosInvoiceSaleSummary.nullable(),
  })
  .openapi("PosInvoice");

export const posListInvoicesSchema = z.object({
  from: z.string().optional().openapi({ description: "ISO date/time, inclusive (issued_at >= from)" }),
  to: z.string().optional().openapi({ description: "ISO date/time, exclusive (issued_at < to)" }),
  q: z.string().trim().max(100).optional().openapi({ description: "Invoice number or customer name contains" }),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  cursor: z.string().regex(/^\d{1,9}$/).optional().openapi({ description: "next_cursor of the previous page" }),
});

export const PosInvoiceListResponse = z
  .object({
    invoices: z.array(PosInvoice),
    next_cursor: z.string().nullable().openapi({ description: "Pass back as `cursor` for the next page; null = no more" }),
  })
  .openapi("PosInvoiceListResponse");
