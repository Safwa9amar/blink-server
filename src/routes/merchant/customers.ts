// Private-store customers: the merchant's member list, access requests,
// add-by-phone, block/unblock and the invite link / QR code.
import { phoneKey } from "../../lib/phone-key";
import { nextStatusForAction } from "../../lib/store-access";
import { notifyStoreAccessGranted } from "../../lib/store-access-copy";
import {
  decideAddByPhone,
  inviteUrl,
  newInviteCode,
  searchTerms,
  toCustomerEntry,
  validPhone,
  type CustomerRow,
} from "../../lib/store-customers";
import { supabaseAdmin } from "../../lib/supabase";
import { bearer, createRoute, errorResponses, IdParam, json, router } from "../../openapi";
import {
  addStoreCustomerSchema,
  listStoreCustomersSchema,
  StoreCustomerActionResponse,
  storeCustomerActionSchema,
  StoreCustomerDeleteResponse,
  StoreCustomerError,
  StoreCustomerListResponse,
  StoreCustomerResponse,
  StoreInviteLinkResponse,
} from "../../validators/merchant-customers";
import { ownedStore } from "./shared";

const app = router();

const COLUMNS = "id, store_id, user_id, phone_key, status, source, created_at, updated_at";
type Row = CustomerRow & { store_id: string };

const STALE = { error: "This customer changed. Reload and try again.", code: "stale" as const };
const NOT_FOUND = { error: "Customer not found" };

/** Entries for rows: users and per-customer order counts for this store, two queries total. */
async function toEntries(storeId: string, rows: Row[]) {
  const userIds = [...new Set(rows.map((r) => r.user_id).filter((x): x is string => !!x))];
  const [{ data: users }, { data: orders }] = userIds.length
    ? await Promise.all([
        supabaseAdmin
          .from("users")
          .select("id, first_name, last_name, phone_number, profile_picture")
          .in("id", userIds),
        supabaseAdmin.from("orders").select("customer_id").eq("store_id", storeId).in("customer_id", userIds),
      ])
    : [{ data: [] }, { data: [] }];
  const byId = new Map((users ?? []).map((u: any) => [u.id as string, u]));
  const counts = new Map<string, number>();
  for (const o of (orders ?? []) as { customer_id: string }[]) {
    counts.set(o.customer_id, (counts.get(o.customer_id) ?? 0) + 1);
  }
  return rows.map((r) => toCustomerEntry(r, r.user_id ? byId.get(r.user_id) : null, r.user_id ? counts.get(r.user_id) ?? 0 : 0));
}

/** PostgREST `or` filter for a name / phone search, or null when `q` is empty. */
async function searchFilter(q: string | undefined) {
  const terms = searchTerms(q);
  if (!terms) return null;
  const safe = terms.text.replace(/[,()%*\\]/g, " ").trim();
  const parts: string[] = [];
  const userOr = [`first_name.ilike.%${safe}%`, `last_name.ilike.%${safe}%`];
  if (terms.digits) userOr.push(`phone_number.ilike.%${terms.digits}%`);
  const { data } = await supabaseAdmin.from("users").select("id").or(userOr.join(",")).limit(200);
  const ids = (data ?? []).map((u: any) => u.id as string);
  if (ids.length) parts.push(`user_id.in.(${ids.join(",")})`);
  if (terms.digits) parts.push(`phone_key.ilike.%${terms.digits}%`);
  return parts.length ? parts.join(",") : "id.is.null"; // matches nothing
}

/** The row plus whether the merchant owns its store. */
async function ownedCustomer(userId: string, id: string) {
  const { data } = await supabaseAdmin.from("store_customers").select(COLUMNS).eq("id", id).maybeSingle();
  if (!data) return null;
  const row = data as Row;
  const store = await ownedStore(userId, row.store_id);
  return store ? { row, store } : null;
}

// ── GET /stores/{id}/customers ───────────────────────────────────────
app.openapi(
  createRoute({
    method: "get",
    path: "/stores/{id}/customers",
    operationId: "listStoreCustomers",
    tags: ["merchant"],
    security: bearer,
    request: { params: IdParam, query: listStoreCustomersSchema },
    responses: {
      200: json(StoreCustomerListResponse),
      401: errorResponses[401],
      403: errorResponses[403],
      404: errorResponses[404],
    },
  }),
  async (c) => {
    const user = c.get("user");
    const { id } = c.req.valid("param");
    const { q, page, limit } = c.req.valid("query");
    if (!(await ownedStore(user.id, id))) return c.json({ error: "Store not found" }, 404);

    const filter = await searchFilter(q);
    const base = () => {
      const b = supabaseAdmin.from("store_customers").select(COLUMNS, { count: "exact" }).eq("store_id", id);
      return filter ? b.or(filter) : b;
    };
    const count = (status: string) =>
      supabaseAdmin
        .from("store_customers")
        .select("id", { count: "exact", head: true })
        .eq("store_id", id)
        .eq("status", status);

    const [reqs, custs, members, requests, blocked] = await Promise.all([
      base().eq("status", "pending").order("created_at", { ascending: false }),
      base()
        .in("status", ["member", "blocked"])
        .order("created_at", { ascending: false })
        .range((page - 1) * limit, page * limit - 1),
      count("member"),
      count("pending"),
      count("blocked"),
    ]);

    const [requestEntries, customerEntries] = await Promise.all([
      toEntries(id, (reqs.data ?? []) as Row[]),
      toEntries(id, (custs.data ?? []) as Row[]),
    ]);
    return c.json(
      {
        requests: requestEntries,
        customers: customerEntries,
        counts: { members: members.count ?? 0, requests: requests.count ?? 0, blocked: blocked.count ?? 0 },
        pagination: { page, limit, total: custs.count ?? 0 },
      },
      200
    );
  }
);

// ── POST /stores/{id}/customers — add by phone ───────────────────────
app.openapi(
  createRoute({
    method: "post",
    path: "/stores/{id}/customers",
    operationId: "addStoreCustomer",
    tags: ["merchant"],
    security: bearer,
    request: { params: IdParam, body: { ...json(addStoreCustomerSchema), required: true } },
    responses: {
      200: json(StoreCustomerResponse),
      400: json(StoreCustomerError, "Bad phone (400) or your own number (code own_phone)"),
      401: errorResponses[401],
      403: errorResponses[403],
      404: errorResponses[404],
      409: json(StoreCustomerError, "Already a member (code already_member)"),
    },
  }),
  async (c) => {
    const user = c.get("user");
    const { id } = c.req.valid("param");
    const { phone } = c.req.valid("json");
    const store = await ownedStore(user.id, id);
    if (!store) return c.json({ error: "Store not found" }, 404);
    if (!validPhone(phone)) return c.json({ error: "Enter a full phone number" }, 400);

    const key = phoneKey(phone);
    if (user.phone_number && phoneKey(user.phone_number) === key) {
      return c.json({ error: "That is your own phone number", code: "own_phone" as const }, 400);
    }

    const { data: found } = await supabaseAdmin
      .from("users")
      .select("id")
      .ilike("phone_number", `%${key}`)
      .limit(1);
    const target = (found?.[0] as { id: string } | undefined) ?? null;

    const { data: rows } = await supabaseAdmin
      .from("store_customers")
      .select(COLUMNS)
      .eq("store_id", id)
      .or(target ? `user_id.eq.${target.id},and(user_id.is.null,phone_key.eq.${key})` : `and(user_id.is.null,phone_key.eq.${key})`);
    const existing =
      ((rows ?? []) as Row[]).find((r) => target && r.user_id === target.id) ?? ((rows ?? []) as Row[])[0] ?? null;

    const decision = decideAddByPhone(existing);
    if (decision.kind === "already_member") {
      return c.json({ error: "Already a customer of this store", code: "already_member" as const }, 409);
    }

    const now = new Date().toISOString();
    const fields = { status: "member", source: "phone", added_by: user.id, decided_at: now, phone_key: key };
    const query =
      decision.kind === "update"
        ? supabaseAdmin
            .from("store_customers")
            .update({ ...fields, ...(target ? { user_id: target.id } : {}) })
            .eq("id", decision.id)
        : supabaseAdmin.from("store_customers").insert({ ...fields, store_id: id, user_id: target?.id ?? null });
    const { data: saved, error } = await query.select(COLUMNS).single();
    if (error || !saved) {
      if (error?.code === "23505") {
        return c.json({ error: "Already a customer of this store", code: "already_member" as const }, 409);
      }
      return c.json({ error: error?.message ?? "Could not add the customer" }, 400);
    }

    if (target) await notifyStoreAccessGranted({ userId: target.id, storeId: id, storeName: store.name });
    const [entry] = await toEntries(id, [saved as Row]);
    return c.json({ customer: entry }, 200);
  }
);

// ── PATCH /store-customers/{id} — approve / decline / block / unblock ─
app.openapi(
  createRoute({
    method: "patch",
    path: "/store-customers/{id}",
    operationId: "updateStoreCustomer",
    tags: ["merchant"],
    security: bearer,
    request: { params: IdParam, body: { ...json(storeCustomerActionSchema), required: true } },
    responses: {
      200: json(StoreCustomerActionResponse, "The updated entry, or { deleted: true } (unblock)"),
      401: errorResponses[401],
      403: errorResponses[403],
      404: errorResponses[404],
      409: json(StoreCustomerError, "Not valid for the current status (invalid_state) or changed meanwhile (stale)"),
    },
  }),
  async (c) => {
    const user = c.get("user");
    const { id } = c.req.valid("param");
    const { action, expected_updated_at } = c.req.valid("json");
    const found = await ownedCustomer(user.id, id);
    if (!found) return c.json(NOT_FOUND, 404);
    const { row, store } = found;

    if (expected_updated_at && new Date(expected_updated_at).getTime() !== new Date(row.updated_at).getTime()) {
      return c.json(STALE, 409);
    }
    const next = nextStatusForAction(row.status, action);
    if (next === null) {
      return c.json({ error: `Cannot ${action} a ${row.status} customer`, code: "invalid_state" as const }, 409);
    }

    if (next === "delete") {
      const { data } = await supabaseAdmin
        .from("store_customers")
        .delete()
        .eq("id", id)
        .eq("updated_at", row.updated_at)
        .select("id");
      if (!data?.length) return c.json(STALE, 409);
      return c.json({ deleted: true }, 200);
    }

    const { data: saved } = await supabaseAdmin
      .from("store_customers")
      .update({ status: next, decided_at: new Date().toISOString() })
      .eq("id", id)
      .eq("updated_at", row.updated_at)
      .select(COLUMNS);
    if (!saved?.length) return c.json(STALE, 409);

    if (action === "approve" && row.user_id) {
      await notifyStoreAccessGranted({ userId: row.user_id, storeId: store.id, storeName: store.name });
    }
    const [entry] = await toEntries(store.id, [saved[0] as Row]);
    return c.json({ customer: entry }, 200);
  }
);

// ── DELETE /store-customers/{id} ─────────────────────────────────────
app.openapi(
  createRoute({
    method: "delete",
    path: "/store-customers/{id}",
    operationId: "deleteStoreCustomer",
    tags: ["merchant"],
    security: bearer,
    request: { params: IdParam },
    responses: {
      200: json(StoreCustomerDeleteResponse),
      401: errorResponses[401],
      403: errorResponses[403],
      404: errorResponses[404],
    },
  }),
  async (c) => {
    const user = c.get("user");
    const { id } = c.req.valid("param");
    if (!(await ownedCustomer(user.id, id))) return c.json(NOT_FOUND, 404);
    await supabaseAdmin.from("store_customers").delete().eq("id", id);
    return c.json({ deleted: true }, 200);
  }
);

// ── Invite link ──────────────────────────────────────────────────────
/** The store's invite code (service-only `store_invites`); creates or, on `reset`, replaces it. Retries once on a unique clash. */
async function ensureInviteCode(storeId: string, reset: boolean) {
  if (!reset) {
    const { data } = await supabaseAdmin.from("store_invites").select("code").eq("store_id", storeId).maybeSingle();
    if (data?.code) return data.code as string;
  }
  for (let attempt = 0; attempt < 2; attempt++) {
    const code = newInviteCode();
    const { error } = await supabaseAdmin
      .from("store_invites")
      .upsert({ store_id: storeId, code, created_at: new Date().toISOString() }, { onConflict: "store_id" });
    if (!error) return code;
    if (error.code !== "23505") break;
  }
  return null;
}

const inviteRoute = (path: string, method: "get" | "post", operationId: string) =>
  createRoute({
    method,
    path,
    operationId,
    tags: ["merchant"],
    security: bearer,
    request: { params: IdParam },
    responses: {
      200: json(StoreInviteLinkResponse),
      400: errorResponses[400],
      401: errorResponses[401],
      403: errorResponses[403],
      404: errorResponses[404],
    },
  });

const inviteHandler = (reset: boolean) => async (c: any) => {
  const user = c.get("user");
  const { id } = c.req.valid("param");
  const store = await ownedStore(user.id, id);
  if (!store) return c.json({ error: "Store not found" }, 404);
  const code = await ensureInviteCode(id, reset);
  if (!code) return c.json({ error: "Could not create the invite link" }, 400);
  return c.json({ code, url: inviteUrl(code) }, 200);
};

app.openapi(inviteRoute("/stores/{id}/invite-link", "get", "getStoreInviteLink"), inviteHandler(false));
app.openapi(inviteRoute("/stores/{id}/invite-link/reset", "post", "resetStoreInviteLink"), inviteHandler(true));

export default app;
