// Blink POS offline sync — product, category and stock operations: payloads, how a stored row is compared,
// and the outcomes. Pure; the handlers are in pos-sync-handlers.ts and call the same code as the online routes.
import { z } from "zod";
import { ADJUST_IN_REASONS, ADJUST_OUT_REASONS } from "./pos-inventory";
import { dateOnly, normalizeSaleUnit, SALE_UNITS, splitProductBarcodes } from "./pos-catalog";
import type { PosStaffRole } from "./pos-auth";
import { effective, type PermissionKey, type Permissions } from "./pos-permissions";
import type { Conflict, MergeFields } from "./pos-sync-merge";
import type { OpOutcome } from "./pos-sync";

const uuid = z.string().uuid();
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

/** The fields of a product a screen can edit. Stock is deliberately absent: it only moves by a difference. */
const FIELD_SCHEMAS = {
  title: z.string().trim().min(1).max(200),
  description: z.string().nullable(),
  brand: z.string(),
  category: z.string().trim(),
  barcodes: z.array(z.string().trim().min(1).max(64)).min(1).max(20),
  /** Codes printed on the carton. [] = none. Absent from an edit = unchanged. */
  pack_barcodes: z.array(z.string().trim().min(1).max(64)).max(20),
  pos_price: z.number().nonnegative(),
  /** Units in one carton; null = no carton. */
  pack_qty: z.number().positive().max(999_999_999).nullable(),
  pack_price: z.number().nonnegative().max(99_999_999.99).nullable(),
  /** Till price levels 2 and 3; null = level not set. */
  price_2: z.number().nonnegative().max(99_999_999.99).nullable(),
  price_3: z.number().nonnegative().max(99_999_999.99).nullable(),
  online_price: z.number().positive(),
  cost_price: z.number().nonnegative().nullable(),
  min_stock: z.number().nonnegative(),
  sale_unit: z.enum(SALE_UNITS),
  production_date: day.nullable(),
  expiry_date: day.nullable(),
  is_available: z.boolean(),
  image: z.string(),
} as const;
export type ProductField = keyof typeof FIELD_SCHEMAS;
export const PRODUCT_FIELDS = Object.keys(FIELD_SCHEMAS) as ProductField[];
/** How each product field is compared when merging an edit (see pos-sync-merge.ts). */
export const PRODUCT_FIELD_KINDS: MergeFields<ProductField> = {
  title: "text", description: "text", brand: "text", category: "text", barcodes: "list", pack_barcodes: "list", pos_price: "money", pack_qty: "quantity", pack_price: "money", price_2: "money", price_3: "money", online_price: "money", cost_price: "money",
  min_stock: "quantity", sale_unit: "text", production_date: "date", expiry_date: "date", is_available: "boolean", image: "text",
};
const partialFields = z.object(FIELD_SCHEMAS).partial().strict();
/** The values of an edit, checked the same way wherever they come from (an operation, or "keep mine"). */
export const productChangesSchema = partialFields.refine((c) => Object.keys(c).length > 0, "Nothing to change.");
/** What the till believed a field was: only compared, never written, so any value (null included) is accepted. */
const baseFields = z.object(Object.fromEntries(PRODUCT_FIELDS.map((f) => [f, z.unknown()])) as Record<ProductField, z.ZodUnknown>).partial().strict();

export const productCreatePayload = z
  .object({
    product_id: uuid,
    title: FIELD_SCHEMAS.title,
    barcodes: FIELD_SCHEMAS.barcodes,
    pack_barcodes: FIELD_SCHEMAS.pack_barcodes.optional(),
    pos_price: FIELD_SCHEMAS.pos_price,
    pack_qty: FIELD_SCHEMAS.pack_qty.optional(),
    pack_price: FIELD_SCHEMAS.pack_price.optional(),
    price_2: FIELD_SCHEMAS.price_2.optional(),
    price_3: FIELD_SCHEMAS.price_3.optional(),
    online_price: FIELD_SCHEMAS.online_price.optional(),
    cost_price: FIELD_SCHEMAS.cost_price.optional(),
    stock: z.number().nonnegative().optional(),
    min_stock: FIELD_SCHEMAS.min_stock.optional(),
    category: FIELD_SCHEMAS.category.optional(),
    sale_unit: FIELD_SCHEMAS.sale_unit.optional(),
    image: FIELD_SCHEMAS.image.optional(),
    description: FIELD_SCHEMAS.description.optional(),
    brand: FIELD_SCHEMAS.brand.optional(),
    production_date: FIELD_SCHEMAS.production_date.optional(),
    expiry_date: FIELD_SCHEMAS.expiry_date.optional(),
  })
  .strict();

export const productUpdatePayload = z
  .object({
    product_id: uuid,
    /** What the till believed each changed field was. */
    base: baseFields,
    changes: partialFields.refine((c) => Object.keys(c).length > 0, "Nothing to change."),
  })
  .strict();

export const productDeletePayload = z.object({ product_id: uuid, /** The editable fields the till knew when the person pressed delete. */ base: baseFields }).strict();

export const stockAdjustPayload = z
  .discriminatedUnion("direction", [
    z.object({
      product_id: uuid,
      direction: z.literal("in"),
      qty: z.number().positive().max(1_000_000),
      sub_reason: z.enum(ADJUST_IN_REASONS),
      unit_cost: z.number().positive().max(100_000_000).optional(),
      expiry_date: day.optional(),
      note: z.string().trim().max(300).optional(),
    }).strict(),
    z.object({
      product_id: uuid,
      direction: z.literal("out"),
      qty: z.number().positive().max(1_000_000),
      sub_reason: z.enum(ADJUST_OUT_REASONS),
      note: z.string().trim().max(300).optional(),
    }).strict(),
  ]);

export const categorySavePayload = z.object({ name: z.string().trim().min(1).max(100), rename_from: z.string().trim().min(1).optional() }).strict();
export const categoryDeletePayload = z.object({ name: z.string().trim().min(1) }).strict();

/** Catalog writes: the owner, or a staff member holding `products_manage` (`stock_adjust` for stock) - managers by default, as the online routes. */
export const canWriteCatalog = (role: PosStaffRole | null, permissions?: Permissions | null, key: PermissionKey = "products_manage") =>
  role === null || effective({ role, permissions }, key);

/** A store_products row (with its pos_barcodes) as the editable fields, ready to compare with what a till sent. */
export function productFieldValues(row: any): Record<ProductField, unknown> {
  const codes = splitProductBarcodes(row.barcode, row.barcodes);
  const nn = (v: unknown) => (v == null ? null : Number(v));
  return {
    title: row.title,
    description: row.description ?? null,
    brand: row.brand ?? "",
    category: row.category ?? "",
    barcodes: codes.barcodes,
    pack_barcodes: codes.pack_barcodes,
    pos_price: nn(row.pos_price),
    pack_qty: nn(row.pack_qty),
    pack_price: nn(row.pack_price),
    price_2: nn(row.price_2),
    price_3: nn(row.price_3),
    online_price: Number(row.price ?? 0),
    cost_price: nn(row.cost_price),
    min_stock: Number(row.min_stock ?? 0),
    sale_unit: normalizeSaleUnit(row.sale_unit) ?? "each",
    production_date: dateOnly(row.production_date),
    expiry_date: dateOnly(row.expiry_date),
    is_available: row.is_available ?? true,
    image: (row.photos ?? [])[0] ?? row.image ?? "",
  };
}

/** Refused for good, and listed for the owner. Same kind as the automatic refusal item (operation_refused) plus the `group`, so dependents join it. */
export function rejectWithIssue(opId: string, ownKind: string, code: string, error: string, details: Record<string, unknown> = {}): OpOutcome {
  return {
    status: "rejected",
    code,
    error,
    result: { group: opId },
    issues: [{ kind: "operation_refused", severity: "rejected", details: { group: opId, op_kind: ownKind, code, error, ...details } }],
  };
}

/** The result of an edit: applied, or review when somebody else changed a field meanwhile. */
export function conflictOutcome(entity: "product" | "supplier" | "supplier_payment", row: { id: string; title: string }, conflicts: Conflict[], applied: string[]): OpOutcome {
  if (!conflicts.length) return { status: "applied", result: { applied } };
  return {
    status: "review",
    result: { applied },
    issues: [{ kind: "edit_conflict", severity: "review", details: { entity, entity_id: row.id, title: row.title, fields: conflicts, applied } }],
  };
}

/** pos_stock_adjust_offline answered. A repeat is success. */
export function adjustOutcome(r: { duplicate: boolean; id?: string; qty_after?: number }): OpOutcome {
  return { status: "applied", result: r.duplicate ? { duplicate: true } : { movement_id: r.id, stock: r.qty_after }, issues: [] };
}

/** What a till's new product turned into: a merge into an existing product of the same barcode, a new row, or a refusal. */
export type ProductCreateDecision<F> = { kind: "merged"; existingId: string } | { kind: "created"; id: string } | { kind: "failed"; fail: F };

/**
 * Create-or-merge by barcode. Two tills creating the same new product at once both pass the first lookup; the loser's
 * insert then hits the barcode's unique key (`barcode_taken`). That is the same situation as "the barcode exists":
 * look the owner up again and merge into it. A `barcode_taken` with no owner left (deleted meanwhile) stays a refusal.
 */
export async function decideProductCreate<F extends { code?: string }>(deps: {
  findExisting: () => Promise<string | null>;
  create: () => Promise<{ ok: true; id: string } | ({ ok: false } & F)>;
}): Promise<ProductCreateDecision<F>> {
  const first = await deps.findExisting();
  if (first) return { kind: "merged", existingId: first };
  const r = await deps.create();
  if (r.ok) return { kind: "created", id: r.id };
  if (r.code === "barcode_taken") {
    const again = await deps.findExisting();
    if (again) return { kind: "merged", existingId: again };
  }
  return { kind: "failed", fail: r as F };
}
