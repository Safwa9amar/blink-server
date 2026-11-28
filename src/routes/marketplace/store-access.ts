import { z } from "@hono/zod-openapi";
import {
  loadStoreAccess,
  loadViewerStoreStatuses,
  requestTransition,
  viewerFromContext,
  type StoreCustomerStatus,
} from "../../lib/store-access";
import { notifyStoreAccessRequest } from "../../lib/store-access-copy";
import { supabaseAdmin } from "../../lib/supabase";
import { bearer, createRoute, errorResponses, IdParam, json, router } from "../../openapi";

const app = router();

const CodedError = z
  .object({ error: z.string(), code: z.string() })
  .openapi("StoreAccessError");

const AccessResponse = z
  .object({
    access: z.enum(["owner", "public", "member", "pending", "declined", "blocked", "none"]),
  })
  .openapi("StoreAccessResponse");

const InviteCodeParam = z.object({
  code: z.string().min(1).openapi({ param: { name: "code", in: "path" } }),
});

const InviteAcceptResponse = z
  .object({
    store_id: z.string(),
    access: z.enum(["owner", "public", "member"]),
  })
  .openapi("StoreInviteAcceptResponse");

const STORE_COLUMNS = "id, name, owner_id, visibility, status";

// ─── Ask to join a private store ─────────────────────────────────────
const requestRoute = createRoute({
  method: "post",
  path: "/stores/{id}/access-request",
  operationId: "requestStoreAccess",
  tags: ["marketplace"],
  security: bearer,
  request: { params: IdParam },
  responses: {
    200: json(AccessResponse, "Request recorded (or already pending / member)"),
    400: json(CodedError, "`not_private` or `own_store`"),
    403: json(CodedError, "`blocked`: the store owner blocked this customer"),
    404: errorResponses[404],
  },
});

app.openapi(requestRoute, async (c) => {
  const { id } = c.req.valid("param");
  const viewer = viewerFromContext(c);

  const { data: store } = await supabaseAdmin
    .from("stores")
    .select(STORE_COLUMNS)
    .eq("id", id)
    .eq("status", "active")
    .maybeSingle();
  if (!store) return c.json({ error: "Store not found" }, 404);

  if (store.owner_id === viewer.id) {
    return c.json({ error: "This is your own store", code: "own_store" }, 400);
  }
  if (store.visibility !== "private") {
    return c.json({ error: "This store is public", code: "not_private" }, 400);
  }

  // Also performs the lazy phone claim, so a row added by phone is found.
  const current = (await loadViewerStoreStatuses([id], viewer)).get(id) ?? null;
  const next = requestTransition(current);
  if (next === "blocked") return c.json({ error: "Access isn't available for this store", code: "blocked" }, 403);
  if (next === "noop") return c.json({ access: current as "member" | "pending" }, 200);

  if (current === "declined") {
    const { data, error } = await supabaseAdmin
      .from("store_customers")
      .update({ status: "pending", source: "request", decided_at: null })
      .eq("store_id", id)
      .eq("user_id", viewer.id)
      .eq("status", "declined")
      .select("id");
    if (error) return c.json({ error: error.message, code: "request_failed" }, 400);
    if (!data?.length) {
      // The row changed under us (e.g. blocked): report what is there now.
      const now = (await loadViewerStoreStatuses([id], viewer)).get(id);
      if (now === "blocked") return c.json({ error: "Access isn't available for this store", code: "blocked" }, 403);
      if (now === "pending" || now === "member") return c.json({ access: now }, 200);
      return c.json({ error: "Request could not be recorded", code: "request_failed" }, 400);
    }
  } else {
    const { error } = await supabaseAdmin
      .from("store_customers")
      .insert({ store_id: id, user_id: viewer.id, status: "pending", source: "request" });
    if (error) {
      // Lost a race with a concurrent request: whatever is there now wins.
      const now = (await loadViewerStoreStatuses([id], viewer)).get(id);
      if (now === "pending" || now === "member") return c.json({ access: now }, 200);
      return c.json({ error: error.message, code: "request_failed" }, 400);
    }
  }

  if (store.owner_id) {
    const { data: me } = await supabaseAdmin
      .from("users")
      .select("first_name, last_name")
      .eq("id", viewer.id)
      .maybeSingle();
    const customerName = [me?.first_name, me?.last_name].filter(Boolean).join(" ").trim() || "A customer";
    await notifyStoreAccessRequest({
      ownerId: store.owner_id,
      storeId: id,
      storeName: store.name,
      customerName,
    });
  }
  return c.json({ access: "pending" as const }, 200);
});

// ─── Cancel my pending request ───────────────────────────────────────
const cancelRoute = createRoute({
  method: "delete",
  path: "/stores/{id}/access-request",
  operationId: "cancelStoreAccessRequest",
  tags: ["marketplace"],
  security: bearer,
  request: { params: IdParam },
  responses: {
    200: json(AccessResponse, "Request withdrawn"),
    404: json(CodedError, "`not_pending`: there is no pending request to cancel"),
  },
});

app.openapi(cancelRoute, async (c) => {
  const { id } = c.req.valid("param");
  const viewer = viewerFromContext(c);

  // Claim first so a pending row added by phone can be cancelled too.
  await loadViewerStoreStatuses([id], viewer);
  const { data } = await supabaseAdmin
    .from("store_customers")
    .delete()
    .eq("store_id", id)
    .eq("user_id", viewer.id)
    .eq("status", "pending")
    .select("id");
  if (!data?.length) return c.json({ error: "No pending request", code: "not_pending" }, 404);
  return c.json({ access: "none" as const }, 200);
});

// ─── Join through an invite link / QR ────────────────────────────────
const acceptRoute = createRoute({
  method: "post",
  path: "/store-invites/{code}/accept",
  operationId: "acceptStoreInvite",
  tags: ["marketplace"],
  security: bearer,
  request: { params: InviteCodeParam },
  responses: {
    200: json(InviteAcceptResponse, "The viewer can now see the store (or already could)"),
    400: json(CodedError, "`invite_failed`: could not join (try again)"),
    403: json(CodedError, "`blocked`: the store owner blocked this customer"),
    404: json(CodedError, "`invite_invalid`: unknown, reset or inactive store"),
  },
});

app.openapi(acceptRoute, async (c) => {
  const { code } = c.req.valid("param");
  const viewer = viewerFromContext(c);

  const { data: invite } = await supabaseAdmin
    .from("store_invites")
    .select("store_id")
    .eq("code", code)
    .maybeSingle();
  const { data: store } = invite
    ? await supabaseAdmin.from("stores").select(STORE_COLUMNS).eq("id", invite.store_id).maybeSingle()
    : { data: null };
  if (!store || store.status !== "active") {
    return c.json({ error: "This invite link is no longer valid", code: "invite_invalid" }, 404);
  }

  if (store.owner_id === viewer.id) return c.json({ store_id: store.id, access: "owner" as const }, 200);
  if (store.visibility !== "private") return c.json({ store_id: store.id, access: "public" as const }, 200);

  const current: StoreCustomerStatus | null =
    (await loadViewerStoreStatuses([store.id], viewer)).get(store.id) ?? null;
  if (current === "blocked") {
    return c.json({ error: "Access isn't available for this store", code: "blocked" }, 403);
  }
  if (current === "member") return c.json({ store_id: store.id, access: "member" as const }, 200);

  const now = new Date().toISOString();
  if (current) {
    // pending / declined → member (the source stays what it was, e.g. "request").
    // Guarded: a concurrent block (or an existing member) is never overwritten.
    await supabaseAdmin
      .from("store_customers")
      .update({ status: "member", decided_at: now })
      .eq("store_id", store.id)
      .eq("user_id", viewer.id)
      .in("status", ["pending", "declined"]);
  } else {
    const { error } = await supabaseAdmin
      .from("store_customers")
      .insert({ store_id: store.id, user_id: viewer.id, status: "member", source: "link", decided_at: now });
    // Lost a race with a concurrent insert: the re-read below returns per its status.
    if (error && error.code !== "23505") {
      return c.json({ error: "Could not join the store", code: "invite_failed" }, 400);
    }
  }
  // Re-read: a concurrent block must still win.
  const access = await loadStoreAccess(store, viewer);
  if (access === "blocked") {
    return c.json({ error: "Access isn't available for this store", code: "blocked" }, 403);
  }
  if (access !== "member") {
    // e.g. a concurrent request left the row pending: not a member yet.
    return c.json({ error: "Could not join the store", code: "invite_failed" }, 400);
  }
  return c.json({ store_id: store.id, access: "member" as const }, 200);
});

export default app;
