// Staff review of merchant stores: approve, reject (in review) or deactivate
// (live), from the dashboard's /verification page. Tagged admin-* so it stays
// out of the mobile client (orval skips it). Decisions are checked against
// the store's current state and what the reviewer saw (`expected_updated_at`),
// and written with optimistic concurrency (rules: src/lib/store-review.ts).
// Approval is refused while the owner is leaving Blink (account deletion
// request pending or completed: 409 owner_leaving); rejecting / deactivating
// stays allowed.
// Each decision notifies the store owner (copy + deep link:
// src/lib/store-review-copy.ts). An approval also verifies every document the
// store has (what the reviewer saw). Staff verify / reject documents one by one
// with PATCH /merchant/admin/stores/{id}/documents (rules:
// src/lib/store-documents.ts, copy: src/lib/store-document-copy.ts).
// Product / price / pack review lives in admin-catalog-review.ts; the merchant
// resubmits in stores-resubmit.ts.
import { z } from "@hono/zod-openapi";
import { applyDocumentReview, applyStoreReview } from "../../lib/staff-catalog-actions";
import { requireStaffRole } from "../../middleware/staff-roles";
import { bearer, createRoute, errorResponses, IdParam, json, router } from "../../openapi";
import {
  AdminReviewedStoreSchema,
  reviewStoreDocumentSchema,
  reviewStoreSchema,
  StoreDocumentReviewError,
  StoreReviewError,
} from "../../validators/merchant";

const app = router();

/** Same roles as the dashboard's /verification (ROLE_ACCESS); super_admin is implied. */
const storeStaff = requireStaffRole("ops_admin", "hr_admin");

const storeRoute = createRoute({
  method: "patch",
  path: "/admin/stores/{id}/status",
  operationId: "reviewMerchantStore",
  tags: ["admin-merchant"],
  security: bearer,
  middleware: [storeStaff] as const,
  request: { params: IdParam, body: { ...json(reviewStoreSchema), required: true } },
  responses: {
    200: json(z.object({ store: AdminReviewedStoreSchema }), "Decided (or nothing to change: the current row)"),
    400: json(StoreReviewError, "Bad request (code note_required)"),
    401: errorResponses[401],
    403: errorResponses[403],
    404: errorResponses[404],
    409: json(
      StoreReviewError,
      "Refused against the current state (code stale | invalid_state), or an approval while the owner has an account deletion request pending or completed (code owner_leaving)"
    ),
  },
});

app.openapi(storeRoute, async (c) => {
  const staff = c.get("user");
  const { id } = c.req.valid("param");
  const body = c.req.valid("json");
  const r = await applyStoreReview(staff.id, id, body);
  if (!r.ok) return r.status === 404 ? c.json({ error: r.error }, 404) : c.json({ error: r.error, code: r.code }, r.status);
  return c.json({ store: r.store as any }, 200);
});

// ─── One document: verify / reject (PATCH …/documents) ──────────────
// Same staff as the store review. The verdict is on the document's current
// value (`expected_value` = what the reviewer looked at) and stops counting
// once the merchant replaces it. Notifies the owner of a rejection, and when
// every required document is verified.
const documentRoute = createRoute({
  method: "patch",
  path: "/admin/stores/{id}/documents",
  operationId: "reviewMerchantStoreDocument",
  tags: ["admin-merchant"],
  security: bearer,
  middleware: [storeStaff] as const,
  request: { params: IdParam, body: { ...json(reviewStoreDocumentSchema), required: true } },
  responses: {
    200: json(z.object({ store: AdminReviewedStoreSchema }), "Recorded (or nothing to change: the current row)"),
    400: json(StoreDocumentReviewError, "Bad request (code note_required | document_missing)"),
    401: errorResponses[401],
    403: errorResponses[403],
    404: errorResponses[404],
    409: json(StoreDocumentReviewError, "The document or the store changed since the reviewer saw it (code stale)"),
  },
});

app.openapi(documentRoute, async (c) => {
  const staff = c.get("user");
  const { id } = c.req.valid("param");
  const body = c.req.valid("json");
  const r = await applyDocumentReview(staff.id, id, body);
  if (!r.ok) return r.status === 404 ? c.json({ error: r.error }, 404) : c.json({ error: r.error, code: r.code }, r.status);
  return c.json({ store: r.store as any }, 200);
});

export default app;
