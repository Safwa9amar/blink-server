// Staff review of merchant catalogs: manual products, price suggestions and
// packs. Tagged admin-* so it stays out of the mobile client (orval skips it);
// the dashboard calls it (super_admin / commerce_admin). Decisions are checked
// against the row's current state and what the reviewer saw (`expected_*`),
// and written with optimistic concurrency (src/lib/product-review.ts,
// src/lib/pack-review.ts). Every decision notifies the store owner (copy +
// deep links: src/lib/catalog-review-copy.ts).
import { z } from "@hono/zod-openapi";
import { applyPackReview, applyProductReview } from "../../lib/staff-catalog-actions";
import { requireStaffRole } from "../../middleware/staff-roles";
import { bearer, createRoute, errorResponses, IdParam, json, router } from "../../openapi";
import { StoreProductSchema } from "../../validators/marketplace";
import { CatalogError, PackSchema, reviewPackSchema, reviewProductSchema } from "../../validators/merchant";

const app = router();

/** Same roles as the dashboard's /merchant-pricing and /packs-management. */
const catalogStaff = requireStaffRole("commerce_admin");

// ─── Staff: review a manual product / a price suggestion ─────────────
const productRoute = createRoute({
  method: "patch",
  path: "/admin/products/{id}/review",
  operationId: "reviewMerchantProduct",
  tags: ["admin-merchant"],
  security: bearer,
  middleware: [catalogStaff] as const,
  request: { params: IdParam, body: { ...json(reviewProductSchema), required: true } },
  responses: {
    200: json(z.object({ product: StoreProductSchema }), "Decided (or nothing to change: the current row)"),
    400: json(CatalogError, "Bad request (code note_required)"),
    401: errorResponses[401],
    403: errorResponses[403],
    404: errorResponses[404],
    409: json(CatalogError, "Refused against the current state (code stale | not_pending | no_suggestion)"),
  },
});

app.openapi(productRoute, async (c) => {
  const staff = c.get("user");
  const { id } = c.req.valid("param");
  const body = c.req.valid("json");
  const r = await applyProductReview(staff.id, id, body);
  if (!r.ok) return r.status === 404 ? c.json({ error: r.error }, 404) : c.json({ error: r.error, code: r.code }, r.status);
  return c.json({ product: r.product as any }, 200);
});

// ─── Staff: approve / reject / deactivate a pack ─────────────────────
// active → approves a pack in review (reviewed_at = now, note cleared);
// inactive → rejects one in review or takes a live one down (reviewed_at
// cleared, the mandatory note kept as the pack's review_note).
const packRoute = createRoute({
  method: "patch",
  path: "/admin/packs/{id}/status",
  operationId: "reviewMerchantPack",
  tags: ["admin-merchant"],
  security: bearer,
  middleware: [catalogStaff] as const,
  request: { params: IdParam, body: { ...json(reviewPackSchema), required: true } },
  responses: {
    200: json(z.object({ pack: PackSchema })),
    400: json(CatalogError, "Bad request (code note_required)"),
    401: errorResponses[401],
    403: errorResponses[403],
    404: errorResponses[404],
    409: json(CatalogError, "Refused against the current state (code stale | invalid_state)"),
  },
});

app.openapi(packRoute, async (c) => {
  const staff = c.get("user");
  const { id } = c.req.valid("param");
  const body = c.req.valid("json");
  const r = await applyPackReview(staff.id, id, body);
  if (!r.ok) return r.status === 404 ? c.json({ error: r.error }, 404) : c.json({ error: r.error, code: r.code }, r.status);
  return c.json({ pack: r.pack as any }, 200);
});

export default app;
