// Staff review of a rider's verification documents. Tagged admin-* so it
// stays out of the mobile client (orval skips it); the dashboard calls it
// (Become a Partner piece 4). `{id}` is the rider's user id.
import { z } from "@hono/zod-openapi";
import { requestRiderVerification, reviewRiderDocument } from "../../lib/rider-review";
import { requireStaff } from "../../middleware/auth";
import {
  bearer,
  createRoute,
  ErrorSchema,
  errorResponses,
  json,
  router,
} from "../../openapi";
import {
  RequestRiderVerificationResponse,
  requestRiderVerificationSchema,
  reviewRiderDocumentSchema,
  RiderDocumentsConflict,
  RiderDocumentsResponse,
  RiderStaleReviewError,
} from "../../validators/riders";
import { documentsView, RiderDataUnavailableError } from "./verification-shared";

const app = router();

// ─── Staff: verify / reject one rider document ───────────────────────
app.openapi(
  createRoute({
    method: "patch",
    path: "/admin/riders/{id}/documents",
    operationId: "reviewRiderDocument",
    tags: ["admin-riders"],
    security: bearer,
    middleware: [requireStaff()] as const,
    request: {
      params: z.object({
        id: z
          .string()
          .uuid()
          .openapi({ param: { name: "id", in: "path" } }),
      }),
      body: { ...json(reviewRiderDocumentSchema), required: true },
    },
    responses: {
      200: json(RiderDocumentsResponse),
      400: errorResponses[400],
      401: errorResponses[401],
      403: errorResponses[403],
      404: errorResponses[404],
      409: json(
        z.union([RiderStaleReviewError, RiderDocumentsConflict]),
        "Stale review or concurrent change",
      ),
      503: json(ErrorSchema, "Service unavailable"),
    },
  }),
  async (c) => {
    const { id: userId } = c.req.valid("param");
    const { document, status, note, path } = c.req.valid("json");
    const unavailable = () =>
      c.json({ error: "Service unavailable, please retry" }, 503);
    try {
      const res = await reviewRiderDocument(
        userId,
        { document, status, note, path },
        c.get("user").id,
      );
      if (!res.ok) {
        switch (res.error) {
          case "not_found":
            return c.json({ error: "Rider not found" }, 404);
          case "stale":
            return c.json(
              {
                error:
                  "The rider replaced this document, reload and review again",
                code: "stale_review" as const,
              },
              409,
            );
          case "not_uploaded":
            return c.json({ error: "Document not uploaded" }, 400);
          case "conflict":
            return c.json(
              {
                error: "Documents changed concurrently, please retry",
                code: "documents_conflict" as const,
              },
              409,
            );
          default:
            return unavailable();
        }
      }
      return c.json(
        await documentsView(res.after, res.before.vehicle_type),
        200,
      );
    } catch (e) {
      if (e instanceof RiderDataUnavailableError) return unavailable();
      throw e;
    }
  },
);

// ─── Staff: ask the rider for a new verification of some documents ───
app.openapi(
  createRoute({
    method: "post",
    path: "/admin/riders/{id}/verification-request",
    operationId: "requestRiderVerification",
    tags: ["admin-riders"],
    security: bearer,
    middleware: [requireStaff()] as const,
    request: {
      params: z.object({
        id: z
          .string()
          .uuid()
          .openapi({ param: { name: "id", in: "path" } }),
      }),
      body: { ...json(requestRiderVerificationSchema), required: true },
    },
    responses: {
      200: json(RequestRiderVerificationResponse),
      400: json(
        z.union([
          ErrorSchema,
          z.object({ error: z.string(), code: z.literal("not_required") }),
        ]),
        "Invalid request or document not required",
      ),
      401: errorResponses[401],
      403: errorResponses[403],
      404: errorResponses[404],
      409: json(RiderDocumentsConflict, "Concurrent change"),
      503: json(ErrorSchema, "Service unavailable"),
    },
  }),
  async (c) => {
    const { id: userId } = c.req.valid("param");
    const { documents: keys, note } = c.req.valid("json");
    const unavailable = () =>
      c.json({ error: "Service unavailable, please retry" }, 503);
    try {
      const res = await requestRiderVerification(
        userId,
        keys,
        note,
        c.get("user").id,
      );
      if (!res.ok) {
        switch (res.error) {
          case "not_found":
            return c.json({ error: "Rider not found" }, 404);
          case "not_required":
            return c.json(
              {
                error: "A requested document is not required for this vehicle",
                code: "not_required" as const,
              },
              400,
            );
          case "conflict":
            return c.json(
              {
                error: "Documents changed concurrently, please retry",
                code: "documents_conflict" as const,
              },
              409,
            );
          default:
            return unavailable();
        }
      }
      return c.json(
        {
          verification_status: res.verification_status,
          invalidated: res.invalidated,
          missing: res.missing,
        },
        200,
      );
    } catch (e) {
      if (e instanceof RiderDataUnavailableError) return unavailable();
      throw e;
    }
  },
);

export default app;
