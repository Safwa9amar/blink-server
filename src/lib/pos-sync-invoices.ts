// Blink POS offline sync — legal sales invoices ("facture"): the invoice.create / invoice.update payloads,
// how a database error becomes a rejection code, and the row a till keeps. Pure; the handlers are in
// pos-sync-invoice-handlers.ts.
import { z } from "zod";
import type { OpOutcome } from "./pos-sync";
import { rejection } from "./pos-sync-money";

const uuid = z.string().uuid();
const MAX_AMOUNT = 9_999_999_999;
export const INVOICE_PAYMENT_MODES = ["cash", "card", "credit", "cheque", "transfer"] as const;

/** A trimmed string; blank or absent becomes null. */
const optText = (max: number) =>
  z
    .string()
    .max(max)
    .nullish()
    .transform((v) => {
      const t = v?.trim();
      return t ? t : null;
    })
    .pipe(z.string().max(max).nullable());

/** The buyer's legal details as printed on the invoice (a snapshot: later edits of the customer never change it). */
export const invoiceCustomerSnapshot = z
  .object({
    name: z.string().trim().min(1).max(200),
    address: optText(300),
    phone: optText(300),
    nif: optText(40),
    nis: optText(40),
    rc: optText(40),
    ai: optText(40),
  })
  .strict();
export type InvoiceCustomerSnapshot = z.infer<typeof invoiceCustomerSnapshot>;

const amount = z.number().nonnegative().max(MAX_AMOUNT);
export const invoiceTotals = z.object({ ht: amount, vat: amount, vat_rate: z.number().min(0).max(100), ttc: amount }).strict();
const paymentMode = z.enum(INVOICE_PAYMENT_MODES);
const stamp = z.number().nonnegative().max(999_999_999);
const note = z
  .string()
  .max(1000)
  .nullable()
  .transform((v) => (v?.trim() ? v.trim() : null));

export const invoiceCreatePayload = z
  .object({
    invoice_id: uuid,
    sale_id: uuid,
    number: z.string().trim().min(1).max(40),
    issued_at: z.string().datetime({ offset: true }),
    customer_id: uuid.nullable(),
    customer: invoiceCustomerSnapshot,
    payment_mode: paymentMode,
    stamp: stamp.default(0),
    totals: invoiceTotals,
    note: note.nullish().transform((v) => v ?? null),
  })
  .strict();
export type InvoiceCreatePayload = z.infer<typeof invoiceCreatePayload>;

/** Corrects the buyer / note / payment mode / stamp. The number, the sale and the totals never change. */
export const invoiceUpdatePayload = z
  .object({
    invoice_id: uuid,
    customer: invoiceCustomerSnapshot.optional(),
    customer_id: uuid.nullable().optional(),
    note: note.optional(),
    payment_mode: paymentMode.optional(),
    stamp: stamp.optional(),
  })
  .strict();
export type InvoiceUpdatePayload = z.infer<typeof invoiceUpdatePayload>;

export const INVOICE_REJECT_CODES = ["invalid_payload", "pos_role_denied", "sale_not_found", "sale_already_invoiced", "invoice_number_taken", "invoice_id_taken", "invoice_not_found"] as const;

const MESSAGES: Record<string, string> = {
  sale_not_found: "The sale of this invoice was not found.",
  sale_already_invoiced: "This sale already has an invoice.",
  invoice_number_taken: "This invoice number is already used by another invoice of the store.",
  invoice_id_taken: "This invoice id belongs to another store.",
  invoice_not_found: "Invoice not found.",
};
export const invoiceRejection = (opKind: string, code: (typeof INVOICE_REJECT_CODES)[number], details: Record<string, unknown> = {}): OpOutcome =>
  rejection(opKind, code, MESSAGES[code] ?? code, details);

/** A unique violation on pos_invoices → the rejection code it means (null = some other error). */
export function invoiceUniqueViolation(error: { code?: string | null; message?: string | null; details?: string | null } | null | undefined): "sale_already_invoiced" | "invoice_number_taken" | "invoice_id_taken" | null {
  if (!error || (error.code && error.code !== "23505")) return null;
  const text = `${error.message ?? ""} ${error.details ?? ""}`;
  if (/pos_invoices_sale_key|\(sale_id\)/.test(text)) return "sale_already_invoiced";
  if (/pos_invoices_number_key|\(store_id, number\)/.test(text)) return "invoice_number_taken";
  if (/pos_invoices_pkey|\(id\)/.test(text)) return "invoice_id_taken";
  return error.code === "23505" ? "invoice_number_taken" : null;
}

/** The columns an invoice.update writes: only what the payload names. */
export function invoiceUpdateColumns(p: InvoiceUpdatePayload): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (p.customer !== undefined) out.customer = p.customer;
  if (p.note !== undefined) out.note = p.note;
  if (p.payment_mode !== undefined) out.payment_mode = p.payment_mode;
  if (p.stamp !== undefined) out.stamp = p.stamp;
  return out;
}

export const INVOICE_COLUMNS = "id, sale_id, number, issued_at, customer_id, customer, payment_mode, stamp, totals, note, created_by_name, updated_at";

/** A pos_invoices row as the till (and the REST list) shows it. */
export function tillInvoiceRow(r: any) {
  return {
    id: r.id as string,
    sale_id: r.sale_id as string,
    number: r.number as string,
    issued_at: r.issued_at as string,
    customer_id: (r.customer_id ?? null) as string | null,
    customer: r.customer as Record<string, unknown>,
    payment_mode: r.payment_mode as string,
    stamp: Number(r.stamp ?? 0),
    totals: r.totals as Record<string, unknown>,
    note: (r.note ?? null) as string | null,
    created_by_name: (r.created_by_name ?? null) as string | null,
    updated_at: r.updated_at as string,
  };
}
