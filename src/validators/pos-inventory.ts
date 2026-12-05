import { z } from "../openapi";
import { ADJUST_IN_REASONS, ADJUST_OUT_REASONS } from "../lib/pos-inventory";

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "YYYY-MM-DD");

export const PosStockBatch = z
  .object({
    id: z.string().uuid(),
    received_qty: z.number(),
    remaining_qty: z.number(),
    covered_qty: z.number(),
    unit_cost: z.number().nullable(),
    expiry_date: z.string().nullable(),
    source: z.string(),
    source_id: z.string().nullable(),
    supplier_id: z.string().nullable(),
    received_at: z.string(),
  })
  .openapi("PosStockBatch");

export const PosStockMovement = z
  .object({
    id: z.string().uuid(),
    qty_change: z.number(),
    qty_before: z.number(),
    qty_after: z.number(),
    reason: z.string(),
    sub_reason: z.string().nullable(),
    ref_type: z.string().nullable(),
    ref_id: z.string().nullable(),
    uncosted_qty: z.number(),
    unknown_cost_qty: z.number(),
    cost_total: z.number(),
    reversed_at: z.string().nullable(),
    note: z.string().nullable(),
    staff_id: z.string().nullable(),
    staff_name: z.string().nullable(),
    created_at: z.string(),
  })
  .openapi("PosStockMovement");

export const PosProductStock = z
  .object({
    stock: z.number(),
    owed: z.number().openapi({ description: "Units sold past zero, not yet covered" }),
    avg_cost: z.number().nullable(),
    last_cost: z.number().nullable(),
    value_at_cost: z.number(),
    unknown_qty: z.number().openapi({ description: "On-shelf units whose buy price is unknown" }),
    batches: z.array(PosStockBatch),
    movements: z.array(PosStockMovement),
  })
  .openapi("PosProductStock");

export const posStockQuery = z.object({ reason: z.string().optional() });

export const posAdjustStockBody = z
  .discriminatedUnion("direction", [
    z.object({
      direction: z.literal("in"),
      qty: z.number().positive().max(1_000_000),
      sub_reason: z.enum(ADJUST_IN_REASONS),
      unit_cost: z.number().positive().max(100_000_000).optional(),
      expiry_date: day.optional(),
      note: z.string().trim().max(300).optional(),
    }),
    z.object({
      direction: z.literal("out"),
      qty: z.number().positive().max(1_000_000),
      sub_reason: z.enum(ADJUST_OUT_REASONS),
      note: z.string().trim().max(300).optional(),
    }),
  ])
  .openapi("PosAdjustStockBody");

export const PosAdjustStockResponse = z
  .object({ stock: z.number(), movement: PosStockMovement })
  .openapi("PosAdjustStockResponse");
export const posBatchCostBody = z.object({ unit_cost: z.number().positive().max(100_000_000) }).openapi("PosBatchCostBody");
export const PosBatchCostResponse = z
  .object({ batch_id: z.string().uuid(), unit_cost: z.number() })
  .openapi("PosBatchCostResponse");
