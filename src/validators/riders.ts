import { z } from "@hono/zod-openapi";
import { RIDER_DOCUMENT_KEYS } from "../lib/rider-verification";
import { RiderProfileSchema, RiderVerificationStatusSchema, VehicleSchema } from "./auth";

// Only rider-specific fields. Common fields (wilaya, bank_rib) are on users and
// saved via PATCH /auth/profile.
export const updateRiderProfileSchema = z
  .object({
    vehicle_type: z.enum(["bicycle", "motorcycle", "car"]).optional(),
  })
  .openapi("UpdateRiderProfileBody");

export const upsertVehicleSchema = z
  .object({
    brand: z.string().min(1),
    model: z.string().min(1),
    // Empty for a bicycle (no plate); the route requires it for other vehicle types.
    license_plate: z.string().trim().max(20),
    year: z.string().min(1),
    color: z.string().min(1),
    category: z.enum(["standard", "electric", "hybrid"]),
  })
  .openapi("UpsertVehicleBody");

export const RiderProfileResponse = z
  .object({ profile: RiderProfileSchema })
  .openapi("RiderProfileResponse");

/** GET /riders/profile: the profile plus the rider's own customer rating. */
export const RiderProfileDetailResponse = z
  .object({
    profile: RiderProfileSchema,
    /** Average of `orders.rider_rating` (customers rating this rider), 1 decimal; null until rated. */
    rating: z.number().nullable(),
    ratings_count: z.number().int(),
  })
  .openapi("RiderProfileDetailResponse");

export const VehicleResponse = z
  .object({ vehicle: VehicleSchema })
  .openapi("VehicleResponse");

/** GET /riders/vehicle — `vehicle` is null when the rider has none yet. */
export const OptionalVehicleResponse = z
  .object({ vehicle: VehicleSchema.nullable() })
  .openapi("OptionalVehicleResponse");

// ─── Verification (licence + national ID) ────────────────────────────

export const RiderDocumentKeySchema = z
  .enum(RIDER_DOCUMENT_KEYS)
  .openapi("RiderDocumentKey");

export const riderUploadSchema = z
  .object({
    // 8 MiB of bytes = 11_184_812 base64 chars — the bucket's file size limit.
    base64: z.string().min(1).max(11_184_812),
    content_type: z.enum(["image/jpeg", "image/png", "image/webp", "application/pdf"]),
    document: RiderDocumentKeySchema,
  })
  .openapi("RiderUploadBody");

/** Object path in the private rider-documents bucket — pass it to PATCH /riders/documents. */
export const RiderUploadResponse = z.object({ path: z.string() }).openapi("RiderUploadResponse");

/** Paths returned by POST /riders/uploads; a new path resets that document to pending. */
export const updateRiderDocumentsSchema = z
  .object({
    license_front: z.string().min(1).max(300).optional(),
    license_back: z.string().min(1).max(300).optional(),
    id_front: z.string().min(1).max(300).optional(),
    id_back: z.string().min(1).max(300).optional(),
    gray_card_front: z.string().min(1).max(300).optional(),
    gray_card_back: z.string().min(1).max(300).optional(),
    insurance: z.string().min(1).max(300).optional(),
  })
  .openapi("UpdateRiderDocumentsBody");

export const RiderDocumentViewSchema = z
  .object({
    status: z.enum(["pending", "verified", "rejected"]),
    note: z.string().nullable(),
    uploaded_at: z.string(),
    /** Signed URL (1 h) for the preview; null if signing failed. */
    preview_url: z.string().nullable(),
    content_type: z.enum(["image", "pdf"]),
  })
  .openapi("RiderDocumentView");

export const RiderDocumentsResponse = z
  .object({
    verification_status: RiderVerificationStatusSchema,
    /** Documents this rider must provide (bicycle: ID card only; others also licence, gray card, insurance). */
    required_documents: z.array(RiderDocumentKeySchema),
    documents: z.object({
      license_front: RiderDocumentViewSchema.nullable(),
      license_back: RiderDocumentViewSchema.nullable(),
      id_front: RiderDocumentViewSchema.nullable(),
      id_back: RiderDocumentViewSchema.nullable(),
      gray_card_front: RiderDocumentViewSchema.nullable(),
      gray_card_back: RiderDocumentViewSchema.nullable(),
      insurance: RiderDocumentViewSchema.nullable(),
    }),
  })
  .openapi("RiderDocumentsResponse");

export const reviewRiderDocumentSchema = z
  .object({
    document: RiderDocumentKeySchema,
    /** The stored object path being reviewed — rejected (409 stale_review) if
     *  the rider has since replaced the document. */
    path: z.string().min(1).max(300),
    status: z.enum(["verified", "rejected"]),
    /** Shown to the rider on a rejection. */
    note: z.string().max(200).optional(),
  })
  .openapi("ReviewRiderDocumentBody");

export const requestRiderVerificationSchema = z
  .object({
    documents: z
      .array(RiderDocumentKeySchema)
      .min(1)
      .refine((a) => new Set(a).size === a.length, "Documents must be unique"),
    /** Shown to the rider. */
    note: z.string().trim().min(1).max(200),
  })
  .openapi("RequestRiderVerificationBody");

export const RequestRiderVerificationResponse = z
  .object({
    verification_status: RiderVerificationStatusSchema,
    /** Uploaded documents that were marked rejected. */
    invalidated: z.array(RiderDocumentKeySchema),
    /** Requested documents the rider never uploaded. */
    missing: z.array(RiderDocumentKeySchema),
  })
  .openapi("RequestRiderVerificationResponse");

export const RiderRequiredActionSchema = z
  .object({
    key: z.enum(["vehicle_type", "driving_license", "national_id", "vehicle_documents", "verification"]),
    status: z.enum(["done", "missing_info", "in_progress", "rejected"]),
    /** ["vehicle_type"], ["front", "back"], or document keys
     *  (vehicle_documents: gray_card_front / gray_card_back / insurance). */
    missing: z.array(z.string()),
    reason: z.string().nullable(),
  })
  .openapi("RiderRequiredAction");

export const RiderRequiredActionsResponse = z
  .object({
    verification_status: RiderVerificationStatusSchema,
    required_documents: z.array(RiderDocumentKeySchema),
    actions: z.array(RiderRequiredActionSchema),
    completed: z.number().int(),
    total: z.number().int(),
  })
  .openapi("RiderRequiredActionsResponse");

/** 403 when an unverified rider tries to work (go online, accept a job). */
export const RiderNotVerifiedError = z
  .object({ error: z.string(), code: z.enum(["rider_not_verified"]).optional() })
  .openapi("RiderNotVerifiedError");

/** 409 when staff review a document the rider has since replaced. */
export const RiderStaleReviewError = z
  .object({ error: z.string(), code: z.enum(["stale_review"]) })
  .openapi("RiderStaleReviewError");

/** 409 when the rider's documents changed under a concurrent write. */
export const RiderDocumentsConflict = z
  .object({ error: z.string(), code: z.literal("documents_conflict") })
  .openapi("RiderDocumentsConflict");
