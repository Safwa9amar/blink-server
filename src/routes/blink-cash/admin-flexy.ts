// Staff side of Blink POS Flexy: fund a MERCHANT's Blink Cash wallet (a merchant has no balance until staff
// credit it: cash / transfer received), read it, see Blink's own Chargily Pro balance, set the merchant
// commission. Tagged admin-* so orval skips it; every write is audited.
import { randomUUID } from "node:crypto";
import { checkAdjust, mapLimit, round2 } from "../../lib/blink-cash-admin";
import { FLEXY_ORDER_COLS, flexy, flexyEnabled, refreshOrder, type FlexyOrderRow } from "../../lib/flexy-orders";
import { cleanSearch, flexyOrderSearchFilter, flexyTotals, pageRange, sortMerchants, userSearchFilter, walletOrEmpty } from "../../lib/merchant-wallet";
import { recordFinanceAudit } from "../../lib/finance-audit";
import { supabaseAdmin } from "../../lib/supabase";
import { bearer, createRoute, errorResponses, IdParam, json, router, z } from "../../openapi";
import { AdjustWalletBody, AdjustWalletResponse, UserIdParam } from "../../validators/blink-cash-admin";
import { FlexyOrdersAdminResponse, FlexyOrdersQuery, FlexyAdminOrder, MerchantWalletDetail, MerchantWalletQuery, MerchantWalletsQuery, MerchantWalletsResponse } from "../../validators/admin-flexy";
import { callRpc, nameOf, staff, usersById } from "./admin-shared";

const app = router();
const TAG = ["admin-blink-cash"];

const adjustLimit = async () => {
  const { data } = await supabaseAdmin.from("blink_cash_settings").select("adjust_limit_finance_admin").eq("id", true).maybeSingle();
  const v = Number(data?.adjust_limit_finance_admin);
  return Number.isFinite(v) ? v : 50000;
};

// Credit / debit a merchant wallet (kind `adjustment`, shown with the reason).
app.openapi(
  createRoute({
    method: "post",
    path: "/admin/merchant-wallets/{user_id}/adjust",
    operationId: "adjustMerchantBlinkCashWalletAdmin",
    tags: TAG,
    security: bearer,
    middleware: [staff] as const,
    request: { params: UserIdParam, body: { ...json(AdjustWalletBody), required: true } },
    responses: { 200: json(AdjustWalletResponse), 400: errorResponses[400], 401: errorResponses[401], 403: errorResponses[403], 404: errorResponses[404], 409: errorResponses[409] },
  }),
  async (c) => {
    const actor = c.get("user");
    const { user_id } = c.req.valid("param");
    const { amount, reason } = c.req.valid("json");

    const { data: store } = await supabaseAdmin.from("stores").select("id").eq("owner_id", user_id).limit(1).maybeSingle();
    if (!store) return c.json({ error: "Merchant not found" }, 404);
    const { data: wallet } = await supabaseAdmin.from("blink_wallets").select("balance").eq("user_id", user_id).eq("role", "merchant").maybeSingle();

    const decision = checkAdjust({ staffRole: actor.staff_role, amount, limit: await adjustLimit(), balance: Number(wallet?.balance ?? 0) });
    if (!decision.ok) {
      const error = decision.code === "adjust_limit_exceeded" ? "This adjustment is above your limit. Ask a super admin." : decision.code === "insufficient_funds" ? "The wallet balance cannot go below 0" : "Invalid amount";
      return decision.status === 403 ? c.json({ error, code: decision.code }, 403) : decision.status === 409 ? c.json({ error, code: decision.code }, 409) : c.json({ error, code: decision.code }, 400);
    }

    const idem = `adjust:${randomUUID()}`;
    const r = await callRpc<{ id?: string; balance_after?: number | string } | null>("blink_wallet_post", {
      p_user: user_id,
      p_role: "merchant",
      p_amount: round2(amount),
      p_kind: "adjustment",
      p_idem: idem,
      p_ref_type: "staff",
      p_memo: reason,
      p_actor: actor.id,
      p_allow_negative: decision.allowNegative,
    });
    if (!r.ok) return r.status === 404 ? c.json(r.body, 404) : c.json(r.body, 409);
    const balance = Number(r.data?.balance_after ?? 0);
    await recordFinanceAudit({
      actorId: actor.id,
      action: "merchant_wallet.adjust",
      targetType: "wallet",
      targetId: user_id,
      amount: round2(amount),
      reason,
      details: { entry_id: r.data?.id ?? null, idempotency_key: idem, balance_after: balance, role: "merchant", staff_role: actor.staff_role },
    });
    return c.json({ ok: true as const, balance, entry_id: r.data?.id ?? null }, 200);
  }
);

// ─── Merchants + their wallets (every store owner, wallet row or not) ──────────────────
const PAGE_ROWS = 1000;
/** Every row of a paged PostgREST query (the API caps one response at 1000 rows). */
async function fetchAll<T>(build: (from: number, to: number) => PromiseLike<{ data: T[] | null; error: { message: string } | null }>): Promise<T[]> {
  const out: T[] = [];
  for (let from = 0; ; from += PAGE_ROWS) {
    const { data, error } = await build(from, from + PAGE_ROWS - 1);
    if (error) throw new Error(`[flexy-admin] read failed: ${error.message}`);
    out.push(...(data ?? []));
    if ((data?.length ?? 0) < PAGE_ROWS) return out;
  }
}
type StoreRow = { id: string; name: string; owner_id: string };
const storesByOwner = (rows: StoreRow[]) => {
  const m = new Map<string, { id: string; name: string }[]>();
  for (const s of rows) m.set(s.owner_id, [...(m.get(s.owner_id) ?? []), { id: s.id, name: s.name }]);
  return m;
};

app.openapi(
  createRoute({
    method: "get",
    path: "/admin/merchant-wallets",
    operationId: "listMerchantWalletsAdmin",
    tags: TAG,
    security: bearer,
    middleware: [staff] as const,
    request: { query: MerchantWalletsQuery },
    responses: { 200: json(MerchantWalletsResponse), 401: errorResponses[401], 403: errorResponses[403] },
  }),
  async (c) => {
    const { q, status, page, limit } = c.req.valid("query");
    const term = cleanSearch(q ?? "");

    // Owners matching the search: by user fields or by store name.
    let ownerFilter: string[] | null = null;
    if (term) {
      const [{ data: us, error: ue }, { data: ss, error: se }] = await Promise.all([
        supabaseAdmin.from("users").select("id").or(userSearchFilter(term)!).limit(500),
        supabaseAdmin.from("stores").select("owner_id").ilike("name", `%${term}%`).not("owner_id", "is", null).limit(500),
      ]);
      if (ue || se) throw new Error(`[flexy-admin] search failed: ${(ue ?? se)!.message}`);
      ownerFilter = [...new Set([...(us ?? []).map((u) => u.id as string), ...(ss ?? []).map((s) => s.owner_id as string)])];
      if (!ownerFilter.length) return c.json({ items: [], total: 0 }, 200);
    }

    const chunks = ownerFilter ? Array.from({ length: Math.ceil(ownerFilter.length / 100) }, (_, i) => ownerFilter!.slice(i * 100, i * 100 + 100)) : [null];
    const storeRows = (
      await Promise.all(
        chunks.map((ids) =>
          fetchAll<StoreRow>((from, to) => {
            let b = supabaseAdmin.from("stores").select("id, name, owner_id").not("owner_id", "is", null).order("id");
            if (ids) b = b.in("owner_id", ids);
            return b.range(from, to) as any;
          })
        )
      )
    ).flat();
    const stores = storesByOwner(storeRows);
    const owners = [...stores.keys()];
    if (!owners.length) return c.json({ items: [], total: 0 }, 200);

    const wallets = new Map<string, { id: string; balance: number | string; held: number | string; status: string }>();
    for (let i = 0; i < owners.length; i += 100) {
      const { data, error } = await supabaseAdmin.from("blink_wallets").select("id, user_id, balance, held, status").eq("role", "merchant").in("user_id", owners.slice(i, i + 100));
      if (error) throw new Error(`[flexy-admin] wallets read failed: ${error.message}`);
      for (const w of data ?? []) wallets.set(w.user_id as string, w as any);
    }
    const users = await usersById(owners);

    const all = owners.map((id) => {
      const u = users.get(id);
      return { user_id: id, name: nameOf(u) ?? null, phone: u?.phone_number ?? null, email: u?.email ?? null, stores: stores.get(id) ?? [], ...walletOrEmpty(wallets.get(id)) };
    });
    const filtered = status ? all.filter((m) => m.status === status) : all;
    const sorted = sortMerchants(filtered);
    const [from, to] = pageRange(page, limit);
    const slice = sorted.slice(from, to + 1);

    // Last ledger line + 30-day Flexy spend, for this page only.
    const since = new Date(Date.now() - 30 * 24 * 3600_000).toISOString();
    const [last, spent] = await Promise.all([
      mapLimit(slice, 8, async (m) => {
        const w = wallets.get(m.user_id);
        if (!w) return null;
        const { data } = await supabaseAdmin.from("blink_wallet_entries").select("created_at").eq("wallet_id", w.id).order("created_at", { ascending: false }).limit(1).maybeSingle();
        return (data?.created_at as string | undefined) ?? null;
      }),
      slice.length
        ? fetchAll<{ merchant_id: string; price: number | string }>((f, t) =>
            supabaseAdmin.from("flexy_orders").select("merchant_id, price").eq("status", "sent").gte("created_at", since).in("merchant_id", slice.map((m) => m.user_id)).order("created_at").range(f, t) as any
          )
        : Promise.resolve([]),
    ]);
    const spentBy = new Map<string, number>();
    for (const o of spent) spentBy.set(o.merchant_id, (spentBy.get(o.merchant_id) ?? 0) + Number(o.price));

    return c.json({ items: slice.map((m, i) => ({ ...m, last_entry_at: last[i] ?? null, flexy_spent_30d: round2(spentBy.get(m.user_id) ?? 0) })), total: sorted.length }, 200);
  }
);

// One merchant wallet: balance, who it belongs to, and its ledger (flexy_purchase / flexy_refund / adjustment / topup_online …).
app.openapi(
  createRoute({
    method: "get",
    path: "/admin/merchant-wallets/{user_id}",
    operationId: "getMerchantBlinkCashWalletAdmin",
    tags: TAG,
    security: bearer,
    middleware: [staff] as const,
    request: { params: UserIdParam, query: MerchantWalletQuery },
    responses: { 200: json(MerchantWalletDetail), 401: errorResponses[401], 403: errorResponses[403], 404: errorResponses[404] },
  }),
  async (c) => {
    const { user_id } = c.req.valid("param");
    const { page, limit } = c.req.valid("query");
    const { data: storeRows } = await supabaseAdmin.from("stores").select("id, name").eq("owner_id", user_id).order("name");
    if (!storeRows?.length) return c.json({ error: "Merchant not found" }, 404);
    const { data: w } = await supabaseAdmin.from("blink_wallets").select("id, balance, held, status").eq("user_id", user_id).eq("role", "merchant").maybeSingle();
    const u = (await usersById([user_id])).get(user_id);
    const merchant = { user_id, name: nameOf(u) ?? null, phone: u?.phone_number ?? null, stores: storeRows as { id: string; name: string }[] };
    if (!w) return c.json({ ...walletOrEmpty(undefined), merchant, entries: [], total: 0 }, 200);

    const [from, to] = pageRange(page, limit);
    const { data, count, error } = await supabaseAdmin
      .from("blink_wallet_entries")
      .select("id, kind, amount, balance_after, memo, ref_type, ref_id, created_at, actor_id", { count: "exact" })
      .eq("wallet_id", w.id)
      .order("created_at", { ascending: false })
      .range(from, to);
    if (error) throw new Error(`[flexy-admin] entries read failed: ${error.message}`);
    const rows = data ?? [];
    const actors = await usersById(rows.map((r) => r.actor_id as string | null).filter((x): x is string => !!x));
    return c.json(
      {
        ...walletOrEmpty(w as any),
        merchant,
        entries: rows.map((r) => ({
          id: r.id as string,
          kind: r.kind as string,
          amount: Number(r.amount),
          balance_after: Number(r.balance_after),
          memo: (r.memo ?? null) as string | null,
          ref_type: (r.ref_type ?? null) as string | null,
          ref_id: (r.ref_id ?? null) as string | null,
          created_at: r.created_at as string,
          actor_name: r.actor_id ? (nameOf(actors.get(r.actor_id as string)) ?? null) : null,
        })),
        total: count ?? rows.length,
      },
      200
    );
  }
);

// ─── Flexy orders, all merchants (never the voucher keys) ────────────
const ADMIN_ORDER_COLS = "id, created_at, merchant_id, store_id, kind, operator, phone, voucher_name, face_value, price, provider_amount, status, provider_status, error_code";
type AdminOrderRow = {
  id: string; created_at: string; merchant_id: string; store_id: string | null; kind: "topup" | "voucher"; operator: string | null; phone: string | null;
  voucher_name: string | null; face_value: number | string; price: number | string; provider_amount: number | string | null; status: any; provider_status: string | null; error_code: string | null;
};

async function adminOrderViews(rows: AdminOrderRow[]) {
  const users = await usersById(rows.map((r) => r.merchant_id));
  const ids = [...new Set(rows.map((r) => r.store_id).filter((x): x is string => !!x))];
  const names = new Map<string, string>();
  if (ids.length) {
    const { data } = await supabaseAdmin.from("stores").select("id, name").in("id", ids);
    for (const s of data ?? []) names.set(s.id as string, s.name as string);
  }
  return rows.map((r) => ({
    id: r.id,
    created_at: r.created_at,
    merchant: { user_id: r.merchant_id, name: nameOf(users.get(r.merchant_id)) ?? null },
    store: { id: r.store_id, name: r.store_id ? (names.get(r.store_id) ?? null) : null },
    kind: r.kind,
    operator: r.operator,
    phone: r.phone,
    voucher_name: r.voucher_name,
    face_value: Number(r.face_value),
    price: Number(r.price),
    provider_amount: r.provider_amount == null ? null : Number(r.provider_amount),
    status: r.status,
    provider_status: r.provider_status,
    error_code: r.error_code,
  }));
}

app.openapi(
  createRoute({
    method: "get",
    path: "/admin/flexy/orders",
    operationId: "listFlexyOrdersAdmin",
    tags: TAG,
    security: bearer,
    middleware: [staff] as const,
    request: { query: FlexyOrdersQuery },
    responses: { 200: json(FlexyOrdersAdminResponse), 401: errorResponses[401], 403: errorResponses[403] },
  }),
  async (c) => {
    const f = c.req.valid("query");
    const term = cleanSearch(f.q ?? "");
    let search: string | null = null;
    if (term) {
      const [{ data: us }, { data: ss }] = await Promise.all([
        supabaseAdmin.from("users").select("id").or(userSearchFilter(term)!).limit(200),
        supabaseAdmin.from("stores").select("id").ilike("name", `%${term}%`).limit(200),
      ]);
      search = flexyOrderSearchFilter(term, (us ?? []).map((u) => u.id as string), (ss ?? []).map((s) => s.id as string));
    }
    const apply = (b: any) => {
      let x = b;
      if (f.status) x = x.eq("status", f.status);
      if (f.kind) x = x.eq("kind", f.kind);
      if (f.from) x = x.gte("created_at", f.from);
      if (f.to) x = x.lt("created_at", f.to);
      if (search) x = x.or(search);
      return x;
    };
    const [from, to] = pageRange(f.page, f.limit);
    const { data, count, error } = await apply(supabaseAdmin.from("flexy_orders").select(ADMIN_ORDER_COLS, { count: "exact" })).order("created_at", { ascending: false }).range(from, to);
    if (error) throw new Error(`[flexy-admin] orders read failed: ${error.message}`);

    // Totals: delivered orders over the WHOLE filtered range, not just this page.
    const sent = f.status && f.status !== "sent" ? [] : await fetchAll<{ face_value: number | string; price: number | string; provider_amount: number | string | null }>((a, b) =>
      apply(supabaseAdmin.from("flexy_orders").select("face_value, price, provider_amount").eq("status", "sent")).order("created_at").range(a, b)
    );
    return c.json({ items: await adminOrderViews((data ?? []) as AdminOrderRow[]), total: count ?? 0, totals: flexyTotals(sent) }, 200);
  }
);

// Re-ask Chargily about ONE open order (pending / unknown) and settle it — same code as the cron / POS refresh.
app.openapi(
  createRoute({
    method: "post",
    path: "/admin/flexy/orders/{id}/refresh",
    operationId: "refreshFlexyOrderAdmin",
    tags: TAG,
    security: bearer,
    middleware: [staff] as const,
    request: { params: IdParam },
    responses: {
      200: json(FlexyAdminOrder),
      401: errorResponses[401],
      403: errorResponses[403],
      404: errorResponses[404],
      503: json(z.object({ error: z.string() }), "Flexy off"),
    },
  }),
  async (c) => {
    if (!flexyEnabled()) return c.json({ error: "flexy_unavailable" }, 503);
    const { data: row } = await supabaseAdmin.from("flexy_orders").select(FLEXY_ORDER_COLS).eq("id", c.req.valid("param").id).maybeSingle();
    if (!row) return c.json({ error: "Order not found" }, 404);
    await refreshOrder(row as FlexyOrderRow);
    const { data: fresh } = await supabaseAdmin.from("flexy_orders").select(ADMIN_ORDER_COLS).eq("id", (row as FlexyOrderRow).id).single();
    return c.json((await adminOrderViews([fresh as AdminOrderRow]))[0], 200);
  }
);

// Blink's own Chargily Pro balance (what the merchants' purchases draw down). Chargily reports CENTS.
app.openapi(
  createRoute({
    method: "get",
    path: "/admin/flexy/balance",
    operationId: "getFlexyProviderBalanceAdmin",
    tags: TAG,
    security: bearer,
    middleware: [staff] as const,
    responses: {
      200: json(z.object({ balance: z.number(), bonus: z.number() }).openapi("FlexyProviderBalance", { description: "DZD (Chargily's cents / 100)" })),
      401: errorResponses[401],
      403: errorResponses[403],
      503: json(z.object({ error: z.string() }), "Flexy off / Chargily unreachable"),
    },
  }),
  async (c) => {
    if (!flexyEnabled()) return c.json({ error: "flexy_unavailable" }, 503);
    try {
      const b = await flexy().client.getBalance();
      return c.json({ balance: round2(b.balance / 100), bonus: round2(b.bonus / 100) }, 200);
    } catch {
      return c.json({ error: "Chargily Pro unreachable" }, 503);
    }
  }
);

// Merchant commission (% off the face value), per kind. null = env FLEXY_MERCHANT_COMMISSION_PCT.
const Settings = z
  .object({ topup: z.number().min(0).lt(100).nullable(), voucher: z.number().min(0).lt(100).nullable() })
  .openapi("FlexySettings");

app.openapi(
  createRoute({
    method: "get",
    path: "/admin/flexy/settings",
    operationId: "getFlexySettingsAdmin",
    tags: TAG,
    security: bearer,
    middleware: [staff] as const,
    responses: { 200: json(Settings), 401: errorResponses[401], 403: errorResponses[403] },
  }),
  async (c) => {
    const { data } = await supabaseAdmin.from("flexy_settings").select("kind, commission_pct");
    const by = Object.fromEntries((data ?? []).map((r) => [r.kind, r.commission_pct == null ? null : Number(r.commission_pct)]));
    return c.json({ topup: by.topup ?? null, voucher: by.voucher ?? null }, 200);
  }
);

app.openapi(
  createRoute({
    method: "put",
    path: "/admin/flexy/settings",
    operationId: "updateFlexySettingsAdmin",
    tags: TAG,
    security: bearer,
    middleware: [staff] as const,
    request: { body: { ...json(Settings), required: true } },
    responses: { 200: json(Settings), 400: errorResponses[400], 401: errorResponses[401], 403: errorResponses[403] },
  }),
  async (c) => {
    const actor = c.get("user");
    const body = c.req.valid("json");
    for (const kind of ["topup", "voucher"] as const) {
      const { error } = await supabaseAdmin.from("flexy_settings").upsert({ kind, commission_pct: body[kind], updated_by: actor.id, updated_at: new Date().toISOString() }, { onConflict: "kind" });
      if (error) throw new Error(`[flexy] settings write failed: ${error.message}`);
    }
    await recordFinanceAudit({ actorId: actor.id, action: "flexy.settings", targetType: "flexy_settings", targetId: "commission", details: body });
    return c.json(body, 200);
  }
);

export default app;
