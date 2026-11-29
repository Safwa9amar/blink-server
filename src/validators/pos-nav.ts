import { z } from "../openapi";

const count = z.number().int().nonnegative();

/** GET /pos/nav — what the POS sidebar shows live. */
export const PosNavResponse = z
  .object({
    store: z.object({ open: z.boolean(), next_open_at: z.string().nullable(), city: z.string().nullable() }),
    counts: z.object({
      orders_pending: count,
      low_stock: count,
      packs_in_review: count.nullable(),
      customers_owing: count,
      repairs_ready: count.nullable(),
    }),
  })
  .openapi("PosNavResponse");
