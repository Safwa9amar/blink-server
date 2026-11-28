// Validation + response schemas for a private store's customer list
// (/merchant/stores/{id}/customers, /merchant/store-customers/{id}, invite link).
import { z } from "@hono/zod-openapi";
import { PaginationSchema } from "../openapi";

export const listStoreCustomersSchema = z.object({
  q: z.string().optional().openapi({ description: "Name or phone digits" }),
  page: z.coerce.number().int().positive().default(1),
  limit: z.coerce.number().int().positive().max(50).default(20),
});

export const addStoreCustomerSchema = z
  .object({ phone: z.string().trim().min(1) })
  .openapi("AddStoreCustomerBody");

export const STORE_CUSTOMER_ACTIONS = ["approve", "decline", "block", "unblock"] as const;
export const storeCustomerActionSchema = z
  .object({
    action: z.enum(STORE_CUSTOMER_ACTIONS),
    expected_updated_at: z.string().optional().openapi({
      description: "The entry's updated_at as the app last saw it; a mismatch is 409 stale",
    }),
  })
  .openapi("StoreCustomerActionBody");

export const StoreCustomerSchema = z
  .object({
    id: z.string(),
    user_id: z.string().nullable(),
    name: z.string().nullable(),
    avatar: z.string().nullable(),
    phone_masked: z.string(),
    status: z.enum(["member", "pending", "declined", "blocked"]),
    source: z.enum(["phone", "request", "link"]),
    orders_count: z.number().int(),
    on_blink: z.boolean().openapi({ description: "false = added by phone, no Blink account yet" }),
    created_at: z.string(),
    updated_at: z.string(),
  })
  .openapi("StoreCustomer");

export const StoreCustomerListResponse = z
  .object({
    requests: z.array(StoreCustomerSchema).openapi({ description: "All pending requests, newest first" }),
    customers: z.array(StoreCustomerSchema).openapi({ description: "Members and blocked, newest first, paged" }),
    counts: z.object({ members: z.number().int(), requests: z.number().int(), blocked: z.number().int() }),
    pagination: PaginationSchema,
  })
  .openapi("StoreCustomerListResponse");

export const StoreCustomerResponse = z
  .object({ customer: StoreCustomerSchema })
  .openapi("StoreCustomerResponse");

export const StoreCustomerActionResponse = z
  .object({ customer: StoreCustomerSchema.optional(), deleted: z.boolean().optional() })
  .openapi("StoreCustomerActionResponse");

export const StoreCustomerDeleteResponse = z.object({ deleted: z.boolean() }).openapi("StoreCustomerDeleteResponse");

export const StoreCustomerError = z
  .object({
    error: z.string(),
    code: z.enum(["own_phone", "already_member", "invalid_state", "stale"]).optional(),
  })
  .openapi("StoreCustomerError");

export const StoreInviteLinkResponse = z
  .object({ code: z.string(), url: z.string() })
  .openapi("StoreInviteLinkResponse");
