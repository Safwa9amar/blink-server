// Staff Blink Cash wallets (rider by default, ?role=customer for the customer wallet): list / statement, manual adjustments and freeze.
// Tagged admin-* so orval skips it; every write is audited and notifies the owner.
import { mapLimit, round2 } from "../../lib/blink-cash-admin";
import {
  adjustWallet,
  findWallet,
  freezeWallet,
  unfreezeWallet,
  type WalletRow,
} from "../../lib/blink-cash-staff-actions";
import { supabaseAdmin } from "../../lib/supabase";
import { bearer, createRoute, errorResponses, json, router } from "../../openapi";
import {
  AdjustWalletBody,
  AdjustWalletResponse,
  AdminWalletDetailResponse,
  AdminWalletsResponse,
  FreezeResponse,
  ReasonBody,
  UserIdParam,
  WalletRoleQuery,
  WalletEntriesQuery,
  WalletsQuery,
} from "../../validators/blink-cash-admin";
import { nameOf, PAGE_SIZE, searchTerm, staff, usersById, type UserLite } from "./admin-shared";

const app = router();

const TAG = ["admin-blink-cash"];

function toSummary(w: WalletRow, user: UserLite | undefined, lastActivity: string | null) {
  const balance = Number(w.balance);
  const held = Number(w.held);
  return {
    user_id: w.user_id,
    role: w.role,
    name: nameOf(user),
    phone: user?.phone_number ?? null,
    email: user?.email ?? null,
    balance,
    held,
    available: round2(balance - held),
    status: w.status,
    frozen_reason: w.frozen_reason,
    frozen_at: w.frozen_at,
    backfilled_at: w.backfilled_at,
    last_activity_at: lastActivity,
  };
}

const WALLET_COLS = "id, user_id, role, balance, held, status, frozen_reason, frozen_at, backfilled_at";

async function lastActivity(walletId: string): Promise<string | null> {
  const { data } = await supabaseAdmin
    .from("blink_wallet_entries")
    .select("created_at")
    .eq("wallet_id", walletId)
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  return data?.created_at ?? null;
}

// ─── List ────────────────────────────────────────────────────────────
app.openapi(
  createRoute({
    method: "get",
    path: "/admin/wallets",
    operationId: "listBlinkCashWalletsAdmin",
    tags: TAG,
    security: bearer,
    middleware: [staff] as const,
    request: { query: WalletsQuery },
    responses: { 200: json(AdminWalletsResponse), 401: errorResponses[401], 403: errorResponses[403] },
  }),
  async (c) => {
    const { q, status, page, role } = c.req.valid("query");

    // No role = rider wallets only (the list the deployed dashboard expects); "customer" lists the customer wallets.
    let query = supabaseAdmin.from("blink_wallets").select(WALLET_COLS, { count: "exact" }).eq("role", role ?? "rider");
    if (status) query = query.eq("status", status);

    const term = q ? searchTerm(q) : "";
    if (term) {
      const { data: matches, error } = await supabaseAdmin
        .from("users")
        .select("id")
        .or(`first_name.ilike.%${term}%,last_name.ilike.%${term}%,phone_number.ilike.%${term}%,email.ilike.%${term}%`)
        .limit(200);
      if (error) throw new Error(`[blink-cash-admin] user search failed: ${error.message}`);
      const ids = (matches ?? []).map((u) => u.id as string);
      if (!ids.length) return c.json({ wallets: [], total: 0, page, page_size: PAGE_SIZE }, 200);
      query = query.in("user_id", ids);
    }

    const { data, count, error } = await query
      .order("updated_at", { ascending: false })
      .range((page - 1) * PAGE_SIZE, page * PAGE_SIZE - 1);
    if (error) throw new Error(`[blink-cash-admin] wallets read failed: ${error.message}`);

    const rows = (data ?? []) as WalletRow[];
    const [users, last] = await Promise.all([
      usersById(rows.map((w) => w.user_id)),
      mapLimit(rows, 8, (w) => lastActivity(w.id)),
    ]);
    return c.json(
      {
        wallets: rows.map((w, i) => toSummary(w, users.get(w.user_id), last[i])),
        total: count ?? 0,
        page,
        page_size: PAGE_SIZE,
      },
      200
    );
  }
);

// ─── Detail + statement ──────────────────────────────────────────────
app.openapi(
  createRoute({
    method: "get",
    path: "/admin/wallets/{user_id}",
    operationId: "getBlinkCashWalletAdmin",
    tags: TAG,
    security: bearer,
    middleware: [staff] as const,
    request: { params: UserIdParam, query: WalletEntriesQuery },
    responses: {
      200: json(AdminWalletDetailResponse),
      401: errorResponses[401],
      403: errorResponses[403],
      404: errorResponses[404],
    },
  }),
  async (c) => {
    const { user_id } = c.req.valid("param");
    const { page, role } = c.req.valid("query");
    const wallet = await findWallet(user_id, role ?? "rider");
    if (!wallet) return c.json({ error: "Wallet not found" }, 404);

    const [{ data: entries, count, error }, users] = await Promise.all([
      supabaseAdmin
        .from("blink_wallet_entries")
        .select("*", { count: "exact" })
        .eq("wallet_id", wallet.id)
        .order("created_at", { ascending: false })
        .range((page - 1) * PAGE_SIZE, page * PAGE_SIZE - 1),
      usersById([user_id]),
    ]);
    if (error) throw new Error(`[blink-cash-admin] entries read failed: ${error.message}`);

    const rows = (entries ?? []) as Record<string, unknown>[];
    return c.json(
      {
        wallet: toSummary(wallet, users.get(user_id), (rows[0]?.created_at as string | undefined) ?? null),
        entries: rows,
        total: count ?? 0,
        page,
        page_size: PAGE_SIZE,
      },
      200
    );
  }
);

// ─── Adjust ──────────────────────────────────────────────────────────
app.openapi(
  createRoute({
    method: "post",
    path: "/admin/wallets/{user_id}/adjust",
    operationId: "adjustBlinkCashWalletAdmin",
    tags: TAG,
    security: bearer,
    middleware: [staff] as const,
    request: { params: UserIdParam, query: WalletRoleQuery, body: { ...json(AdjustWalletBody), required: true } },
    responses: {
      200: json(AdjustWalletResponse),
      400: errorResponses[400],
      401: errorResponses[401],
      403: errorResponses[403],
      404: errorResponses[404],
      409: errorResponses[409],
    },
  }),
  async (c) => {
    const actor = c.get("user");
    const { user_id } = c.req.valid("param");
    const { amount, reason } = c.req.valid("json");
    const { role } = c.req.valid("query");
    const r = await adjustWallet({ actorId: actor.id, staffRole: actor.staff_role, userId: user_id, amount, reason, role: role ?? "rider" });
    if (r.ok) return c.json({ ok: true as const, balance: r.balance, entry_id: r.entry_id }, 200);
    const { status, body } = r;
    return status === 403 ? c.json(body, 403) : status === 409 ? c.json(body, 409) : status === 404 ? c.json(body, 404) : c.json(body, 400);
  }
);

// ─── Freeze / unfreeze ───────────────────────────────────────────────
app.openapi(
  createRoute({
    method: "post",
    path: "/admin/wallets/{user_id}/freeze",
    operationId: "freezeBlinkCashWalletAdmin",
    tags: TAG,
    security: bearer,
    middleware: [staff] as const,
    request: { params: UserIdParam, query: WalletRoleQuery, body: { ...json(ReasonBody), required: true } },
    responses: {
      200: json(FreezeResponse),
      400: errorResponses[400],
      401: errorResponses[401],
      403: errorResponses[403],
      404: errorResponses[404],
    },
  }),
  async (c) => {
    const { user_id } = c.req.valid("param");
    const { reason } = c.req.valid("json");
    const { role } = c.req.valid("query");
    const r = await freezeWallet(c.get("user").id, user_id, reason, role ?? "rider");
    if (!r.ok) return c.json(r.body, 404);
    return c.json({ ok: true as const, status: "frozen" as const }, 200);
  }
);

app.openapi(
  createRoute({
    method: "post",
    path: "/admin/wallets/{user_id}/unfreeze",
    operationId: "unfreezeBlinkCashWalletAdmin",
    tags: TAG,
    security: bearer,
    middleware: [staff] as const,
    request: { params: UserIdParam, query: WalletRoleQuery },
    responses: { 200: json(FreezeResponse), 401: errorResponses[401], 403: errorResponses[403], 404: errorResponses[404] },
  }),
  async (c) => {
    const { user_id } = c.req.valid("param");
    const { role } = c.req.valid("query");
    const r = await unfreezeWallet(c.get("user").id, user_id, role ?? "rider");
    if (!r.ok) return c.json(r.body, 404);
    return c.json({ ok: true as const, status: "active" as const }, 200);
  }
);

export default app;
