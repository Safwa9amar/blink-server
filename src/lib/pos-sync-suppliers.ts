// Blink POS offline sync — supplier and supplier-payment operations: payloads and pure rules (stage 3B).
// The handlers are in pos-sync-supplier-handlers.ts and call the same code as the online endpoints.
import { z } from "zod";
import { dateOnly } from "./pos-catalog";
import type { OpIssue, OpOutcome } from "./pos-sync";
import { sameValue, type Conflict, type MergeFields } from "./pos-sync-merge";
import { posSupplierBody } from "../validators/pos-suppliers";

const uuid = z.string().uuid();

/** The fields of a supplier a screen can edit. The balance is deliberately absent: it only moves through SQL functions. */
export const SUPPLIER_FIELDS = [
  "name", "contact_name", "email", "phone", "address", "tax_id", "category", "payment_terms", "delivery_schedule", "communication_channel",
  "status", "logo_url", "contract_start_date", "contract_end_date", "monthly_supply_quota", "quality_rating", "notes",
] as const;
export type SupplierField = (typeof SUPPLIER_FIELDS)[number];
/** How each supplier field is compared when merging an edit (see pos-sync-merge.ts). */
export const SUPPLIER_FIELD_KINDS: MergeFields<SupplierField> = {
  name: "text", contact_name: "text", email: "text", phone: "text", address: "text", tax_id: "text", category: "text", payment_terms: "text",
  delivery_schedule: "text", communication_channel: "text", status: "text", logo_url: "text", contract_start_date: "date", contract_end_date: "date",
  monthly_supply_quota: "number", quality_rating: "number", notes: "text",
};
/** What the till believed a field was: only compared, never written, so any value (null included) is accepted. */
const baseFields = z.object(Object.fromEntries(SUPPLIER_FIELDS.map((f) => [f, z.unknown()])) as Record<SupplierField, z.ZodUnknown>).partial().strict();

/** The values of an edit, checked the same way wherever they come from (an operation, or "keep mine"). */
// `status` loses its "active" default here: an edit that does not mention it must not set it.
export const supplierChangesSchema = z
  .object({ ...posSupplierBody.shape, status: z.enum(["active", "inactive"]) })
  .partial()
  .strict()
  .refine((c) => Object.keys(c).length > 0, "Nothing to change.");

export const supplierCreatePayload = posSupplierBody.extend({ supplier_id: uuid });
export const supplierUpdatePayload = z.object({ supplier_id: uuid, base: baseFields, changes: supplierChangesSchema }).strict();
export const supplierDeletePayload = z.object({ supplier_id: uuid, base: baseFields }).strict();

export const paymentCreatePayload = z.object({ payment_id: uuid, supplier_id: uuid, amount: z.number().positive().max(999_999_999), notes: z.string().max(1000).nullish() }).strict();
/** What the till believed the payment was (only compared). Present = "refuse to overwrite a payment someone else edited". */
const paymentBase = z.object({ amount: z.unknown(), notes: z.unknown() }).partial().strict();
export const paymentUpdatePayload = z.object({ payment_id: uuid, amount: z.number().positive().max(999_999_999), notes: z.string().max(1000).nullish(), base: paymentBase.optional() }).strict();

export const PAYMENT_FIELD_KINDS: MergeFields<"amount" | "notes"> = { amount: "money", notes: "text" };
/**
 * A payment edit against what the server has now. Without `base` the edit simply applies (the till never saw the old
 * value). With it, a field the server changed since keeps the SERVER value: the whole edit is held (amount and notes are
 * saved together) and the differing fields are listed for the owner.
 */
export function planPaymentEdit(server: { amount: unknown; notes: unknown }, base: Partial<Record<"amount" | "notes", unknown>> | undefined): Conflict[] {
  if (!base) return [];
  const out: Conflict[] = [];
  for (const f of ["amount", "notes"] as const) {
    if (f in base && !sameValue(PAYMENT_FIELD_KINDS[f], server[f], base[f])) out.push({ field: f, base: base[f] ?? null, mine: undefined, theirs: server[f] ?? null });
  }
  return out;
}
export const paymentDeletePayload = z.object({ payment_id: uuid }).strict();

/** A pos_suppliers row as the editable fields, ready to compare with what a till sent. The balance is never one of them. */
export function supplierFieldValues(row: any): Record<SupplierField, unknown> {
  const nn = (v: unknown) => (v == null ? null : Number(v));
  return {
    name: row.name,
    contact_name: row.contact_name ?? null,
    email: row.email ?? null,
    phone: row.phone,
    address: row.address ?? null,
    tax_id: row.tax_id ?? null,
    category: row.category ?? null,
    payment_terms: row.payment_terms ?? null,
    delivery_schedule: row.delivery_schedule ?? null,
    communication_channel: row.communication_channel ?? null,
    status: row.status,
    logo_url: row.logo_url ?? null,
    contract_start_date: dateOnly(row.contract_start_date),
    contract_end_date: dateOnly(row.contract_end_date),
    monthly_supply_quota: nn(row.monthly_supply_quota),
    quality_rating: nn(row.quality_rating),
    notes: row.notes ?? null,
  };
}

const norm = (s: string) => s.trim().replace(/\s+/g, " ").toLowerCase();
/** The name rule of pos_supplier_create_offline (the SQL function does the real match, under a lock): same name ignoring case and extra spaces. */
export const findSameName = <T extends { id: string; name: string }>(existing: T[], name: string): T | undefined => existing.find((s) => norm(s.name) === norm(name));

/** What pos_supplier_create_offline answers. */
export interface SupplierCreateResult {
  supplier_id: string;
  supplier_name?: string;
  created?: boolean;
  merged?: boolean;
  duplicate?: boolean;
  client_id?: string;
}

/** A repeat is plain success; a merge on the first run says so (an info item for the owner). */
export function supplierCreateOutcome(r: SupplierCreateResult, tillName: string): OpOutcome {
  if (r.duplicate) return { status: "applied", result: { supplier_id: r.supplier_id, duplicate: true, ...(r.merged ? { merged: true } : {}) } };
  if (r.merged) {
    return {
      status: "applied",
      result: { supplier_id: r.supplier_id, merged: true },
      issues: [{ kind: "supplier_merged", severity: "info", details: { name: tillName, existing_name: r.supplier_name ?? tillName, entity_id: r.supplier_id } }],
    };
  }
  return { status: "applied", result: { supplier_id: r.supplier_id } };
}

/** Paying more than is owed leaves a negative balance: recorded, and shown to the owner. */
export function overpaidIssue(name: string, balance: number, supplierId: string): OpIssue | null {
  return balance < 0 ? { kind: "supplier_overpaid", severity: "review", details: { entity_id: supplierId, name, balance } } : null;
}
