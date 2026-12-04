// POS, Flexy (top-ups / cards) and the merchant Flexy wallet
import { z } from "zod";
import { supabaseAdmin } from "../../lib/supabase";
import { dateRange } from "../../lib/mcp-util";
import { flexyEnabled } from "../../lib/flexy-orders";
import { isOpenFlexyStatus, loadFlexyOrderForStaff, staffRefreshFlexyOrder } from "../../lib/flexy-admin";
import { checkMerchantAdjust, adjustMerchantWallet } from "../../lib/merchant-wallet-admin";
import { cleanSearch, walletOrEmpty } from "../../lib/merchant-wallet";
import { defineTool, defineWriteTool, type ToolDef } from "../registry";
import { createdFrom, createdTo, limitField, listResult, must, offsetField, page, uuidField } from "./_shared";
import {
  FLEXY_STATUSES,
  adjustAmountSchema,
  aggregatePosStores,
  frozenAdjustRefusal,
  flexyOrderView,
  flexySummary,
  posSalesSummary,
  posSaleView,
  sumBy,
  type FlexyRow,
  type PosSaleRow,
} from "./pos-helpers";

const READ_ROLES = ["ops_admin", "finance_admin", "commerce_admin"] as const;
const FINANCE_ROLES = ["finance_admin", "ops_admin"] as const;
const SCAN_CAP = 10_000;
const PAGE_ROWS = 1000;

type Row = Record<string, any>;
const fullName = (u?: Row | null) => (u ? [u.first_name, u.last_name].filter(Boolean).join(" ") || null : null);

async function names(ids: (string | null | undefined)[]) {
  const uniq = [...new Set(ids.filter(Boolean) as string[])];
  const out = new Map<string, string | null>();
  for (let i = 0; i < uniq.length; i += 100) {
    const { data } = must(await supabaseAdmin.from("users").select("id, first_name, last_name").in("id", uniq.slice(i, i + 100)));
    for (const u of data as unknown as Row[]) out.set(u.id, fullName(u));
  }
  return out;
}
async function storeNames(ids: (string | null | undefined)[]) {
  const uniq = [...new Set(ids.filter(Boolean) as string[])];
  const out = new Map<string, string>();
  for (let i = 0; i < uniq.length; i += 100) {
    const { data } = must(await supabaseAdmin.from("stores").select("id, name").in("id", uniq.slice(i, i + 100)));
    for (const s of data as unknown as Row[]) out.set(s.id, s.name);
  }
  return out;
}

/** Every row of a filtered query up to SCAN_CAP (PostgREST caps one response at 1000). */
async function scan<T>(build: (from: number, to: number) => PromiseLike<{ data: T[] | null; error: { message: string } | null }>) {
  const out: T[] = [];
  for (let from = 0; from < SCAN_CAP; from += PAGE_ROWS) {
    const { data, error } = await build(from, from + PAGE_ROWS - 1);
    if (error) throw new Error(`Database error: ${error.message}`);
    out.push(...(data ?? []));
    if ((data?.length ?? 0) < PAGE_ROWS) return { rows: out, truncated: false };
  }
  return { rows: out, truncated: true };
}

// ---------------------------------------------------------------- 1
export const listPosStores = defineTool({
  name: "list_pos_stores",
  title: "List stores using POS",
  description:
    "Stores that have POS set up (till staff or sessions), most recently active first: owner, active staff by role, last till activity, POS sales in the last 30 days (count, DZD). Optional search by store name.",
  roles: [...READ_ROLES],
  input: { search: z.string().max(80).optional().describe("Store name contains"), limit: limitField, offset: offsetField },
  handler: async (a) => {
    const { offset, limit } = page(a);
    const [staffRes, sessRes] = await Promise.all([
      scan<Row>((f, t) => supabaseAdmin.from("pos_staff").select("store_id, role, is_active").order("id").range(f, t)),
      scan<Row>((f, t) => supabaseAdmin.from("pos_sessions").select("store_id, last_used_at, created_at").order("created_at", { ascending: false }).order("id").range(f, t)),
    ]);
    let truncated = staffRes.truncated || sessRes.truncated;
    const agg = aggregatePosStores(staffRes.rows as any, sessRes.rows as any);
    let ids = agg.map((s) => s.store_id);
    const term = cleanSearch(a.search ?? "");
    const nameById = new Map<string, Row>();
    if (term) {
      for (let i = 0; i < ids.length; i += 100) {
        const { data } = must(await supabaseAdmin.from("stores").select("id, name").in("id", ids.slice(i, i + 100)).ilike("name", `%${term}%`));
        for (const s of data as unknown as Row[]) nameById.set(s.id, s);
      }
      ids = ids.filter((id) => nameById.has(id));
    }
    const total = ids.length;
    const slice = ids.slice(offset, offset + limit);
    if (!slice.length) return { data: { ...listResult([], total, offset), truncated }, rowCount: 0 };
    const since = new Date(Date.now() - 30 * 86400_000).toISOString();
    const [{ data: stores }, salesScan] = await Promise.all([
      supabaseAdmin.from("stores").select("id, name, status, owner_id, wilaya").in("id", slice).then(must),
      scan<Row>((f, t) => supabaseAdmin.from("pos_sales").select("store_id, total_amount").in("store_id", slice).is("cancelled_at", null).gte("sale_date", since).order("sale_date", { ascending: false }).order("id").range(f, t)),
    ]);
    const sales = salesScan.rows;
    truncated = truncated || salesScan.truncated;
    const owners = await names((stores as unknown as Row[]).map((s) => s.owner_id));
    const byStore = new Map((stores as unknown as Row[]).map((s) => [s.id, s]));
    const salesBy = sumBy(sales as unknown as Row[], (r) => r.store_id, (r) => Number(r.total_amount));
    const items = slice.map((id) => {
      const s = byStore.get(id);
      const g = agg.find((x) => x.store_id === id)!;
      return {
        store_id: id,
        store_name: s?.name ?? null,
        store_status: s?.status ?? null,
        wilaya: s?.wilaya ?? null,
        owner_id: s?.owner_id ?? null,
        owner_name: s ? (owners.get(s.owner_id) ?? null) : null,
        staff_active: g.staff_active,
        staff_by_role: g.staff_by_role,
        sessions: g.sessions,
        last_active_at: g.last_active_at,
        sales_30d: salesBy[id]?.count ?? 0,
        sales_30d_amount: salesBy[id]?.amount ?? 0,
      };
    });
    return { data: { currency: "DZD", ...listResult(items, total, offset), truncated }, rowCount: items.length };
  },
});

// ---------------------------------------------------------------- 2
export const listPosSales = defineTool({
  name: "list_pos_sales",
  title: "List POS sales",
  description:
    "POS till sales newest first (receipt, total, discount, payment type, paid, cancelled/refund cash+credit, cancel reason). Filters: store_id, status, payment_type, dates. Returns totals over the whole range (DZD).",
  roles: [...READ_ROLES],
  input: {
    store_id: uuidField("Store id").optional(),
    status: z.enum(["active", "cancelled", "all"]).optional().describe("Default all"),
    payment_type: z.enum(["cash", "card", "credit"]).optional(),
    created_from: createdFrom,
    created_to: createdTo,
    limit: limitField,
    offset: offsetField,
  },
  handler: async (a) => {
    const { offset, from, to } = page(a);
    const r = dateRange(a.created_from, a.created_to);
    const apply = (q: any) => {
      if (a.store_id) q = q.eq("store_id", a.store_id);
      if (a.payment_type) q = q.eq("payment_type", a.payment_type);
      if (a.status === "active") q = q.is("cancelled_at", null);
      if (a.status === "cancelled") q = q.not("cancelled_at", "is", null);
      if (r.gte) q = q.gte("sale_date", r.gte);
      if (r.lt) q = q.lt("sale_date", r.lt);
      return q;
    };
    const { data, count } = must(await apply(supabaseAdmin.from("pos_sales").select(SALE_COLS, { count: "exact" })).order("sale_date", { ascending: false }).order("id").range(from, to));
    const { rows, truncated } = await scan<PosSaleRow>((f, t) => apply(supabaseAdmin.from("pos_sales").select("store_id, total_amount, discount, payment_type, cancelled_at, refund_cash, refund_credit")).order("sale_date", { ascending: false }).order("id").range(f, t));
    const sn = await storeNames((data as unknown as Row[]).map((s) => s.store_id));
    const items = (data as unknown as Row[]).map((s) => ({ ...posSaleView(s), store_name: sn.get(s.store_id) ?? null }));
    return { data: { currency: "DZD", totals: { ...posSalesSummary(rows), truncated }, ...listResult(items, count, offset) }, rowCount: items.length };
  },
});
const SALE_COLS = "id, store_id, receipt_no, staff_id, customer_id, total_amount, discount, payment_type, sale_date, amount_paid, due_date, cancelled_at, cancelled_by_name, cancel_reason, refund_cash, refund_credit";

// ---------------------------------------------------------------- 3
export const getPosSale = defineTool({
  name: "get_pos_sale",
  title: "Get POS sale",
  description: "One POS sale with its lines (title, qty, price, discount), till staff name and customer name (no phone), cancel/refund details and the store.",
  roles: [...READ_ROLES],
  input: { sale_id: uuidField("POS sale id") },
  handler: async (a) => {
    const { data: sale } = must(await supabaseAdmin.from("pos_sales").select(SALE_COLS + ", cancel_note").eq("id", a.sale_id).maybeSingle());
    if (!sale) throw new Error("POS sale not found");
    const s = sale as unknown as Row;
    const [items, staff, cust, store] = await Promise.all([
      supabaseAdmin.from("pos_sale_items").select("id, product_title, quantity, price, discount, pack_id").eq("sale_id", s.id).order("created_at").then(must),
      s.staff_id ? supabaseAdmin.from("pos_staff").select("name, role").eq("id", s.staff_id).maybeSingle().then(must) : Promise.resolve({ data: null }),
      s.customer_id ? supabaseAdmin.from("pos_customers").select("name").eq("id", s.customer_id).maybeSingle().then(must) : Promise.resolve({ data: null }),
      supabaseAdmin.from("stores").select("id, name").eq("id", s.store_id).maybeSingle().then(must),
    ]);
    return {
      data: {
        currency: "DZD",
        ...posSaleView(s),
        cancel_note: s.cancel_note ?? null,
        store_name: (store.data as Row | null)?.name ?? null,
        staff: staff.data ? { name: (staff.data as Row).name, role: (staff.data as Row).role } : null,
        customer_name: (cust.data as Row | null)?.name ?? null,
        items: (items.data as unknown as Row[]).map((i) => ({
          title: i.product_title,
          quantity: Number(i.quantity),
          price: Number(i.price),
          discount: Number(i.discount),
          is_pack: !!i.pack_id,
        })),
      },
      rowCount: 1,
    };
  },
});

// ---------------------------------------------------------------- 4
const FLEXY_COLS =
  "id, created_at, updated_at, settled_at, merchant_id, store_id, staff_id, kind, operator, mode, voucher_name, voucher_category, quantity, face_value, price, commission_pct, provider_amount, status, provider_status, provider_payload, error_code, error_message";

export const listFlexyOrders = defineTool({
  name: "list_flexy_orders",
  title: "List Flexy orders",
  description:
    "Flexy top-up and card orders newest first: kind, operator, status, face value, merchant price, Chargily cost, error code/message, request id (Chargily Pro reference). Filters: merchant_id, store_id, status, kind, operator, dates. No phone numbers/keys.",
  roles: [...READ_ROLES],
  input: {
    merchant_id: uuidField("Merchant user id").optional(),
    store_id: uuidField("Store id").optional(),
    status: z.enum(FLEXY_STATUSES).optional(),
    kind: z.enum(["topup", "voucher"]).optional().describe("topup = mobile credit, voucher = card"),
    operator: z.string().max(40).optional().describe("Operator name contains"),
    created_from: createdFrom,
    created_to: createdTo,
    limit: limitField,
    offset: offsetField,
  },
  handler: async (a) => {
    const { offset, from, to } = page(a);
    const r = dateRange(a.created_from, a.created_to);
    const op = cleanSearch(a.operator ?? "");
    const apply = (q: any) => {
      if (a.merchant_id) q = q.eq("merchant_id", a.merchant_id);
      if (a.store_id) q = q.eq("store_id", a.store_id);
      if (a.status) q = q.eq("status", a.status);
      if (a.kind) q = q.eq("kind", a.kind);
      if (op) q = q.ilike("operator", `%${op}%`);
      if (r.gte) q = q.gte("created_at", r.gte);
      if (r.lt) q = q.lt("created_at", r.lt);
      return q;
    };
    const { data, count } = must(await apply(supabaseAdmin.from("flexy_orders").select(FLEXY_COLS, { count: "exact" })).order("created_at", { ascending: false }).order("id").range(from, to));
    const rows = data as unknown as FlexyRow[];
    const [mn, sn] = await Promise.all([names(rows.map((x) => x.merchant_id)), storeNames(rows.map((x) => x.store_id))]);
    const { rows: all, truncated } = await scan<FlexyRow>((f, t) => apply(supabaseAdmin.from("flexy_orders").select("status, kind, operator, face_value, price, provider_amount")).order("created_at", { ascending: false }).order("id").range(f, t));
    const items = rows.map((x) => ({ ...flexyOrderView(x), merchant_name: mn.get(x.merchant_id) ?? null, store_name: sn.get(x.store_id) ?? null }));
    return { data: { currency: "DZD", totals: { ...flexySummary(all), truncated }, ...listResult(items, count, offset) }, rowCount: items.length };
  },
});

// ---------------------------------------------------------------- 5
export const getFlexyOrder = defineTool({
  name: "get_flexy_order",
  title: "Get Flexy order",
  description: "One Flexy order by id (= Chargily request number): status, provider status and queue id, error, amounts, commission, merchant and store, whether it can be refreshed. No phone, serial or key.",
  roles: [...READ_ROLES],
  input: { order_id: uuidField("Flexy order id") },
  handler: async (a) => {
    const { data } = must(await supabaseAdmin.from("flexy_orders").select(FLEXY_COLS).eq("id", a.order_id).maybeSingle());
    if (!data) throw new Error("Flexy order not found");
    const o = data as unknown as FlexyRow;
    const [mn, sn] = await Promise.all([names([o.merchant_id]), storeNames([o.store_id])]);
    return {
      data: {
        currency: "DZD",
        ...flexyOrderView(o),
        merchant_name: mn.get(o.merchant_id) ?? null,
        store_name: sn.get(o.store_id) ?? null,
        can_refresh: isOpenFlexyStatus(o.status),
      },
      rowCount: 1,
    };
  },
});

// ---------------------------------------------------------------- 6
export const listMerchantWallets = defineTool({
  name: "list_merchant_wallets",
  title: "List merchant Flexy wallets",
  description: "Merchant Blink Cash wallets (the balance Flexy spends), highest balance first: merchant, stores, balance, held, status, Flexy spent in the last 30 days. Filters: search (merchant name), status, min_balance.",
  roles: [...FINANCE_ROLES, "commerce_admin"],
  input: {
    search: z.string().max(80).optional().describe("Merchant name / store name contains"),
    status: z.enum(["active", "frozen"]).optional(),
    min_balance: z.number().optional().describe("DZD"),
    limit: limitField,
    offset: offsetField,
  },
  handler: async (a) => {
    const { offset, from, to } = page(a);
    const term = cleanSearch(a.search ?? "");
    let truncated = false;
    const applyWallet = (q: any) => {
      if (a.status) q = q.eq("status", a.status);
      if (a.min_balance != null) q = q.gte("balance", a.min_balance);
      return q;
    };
    let rows: Row[];
    let count: number | null;
    if (term) {
      // Name match restricted to merchant wallet owners: collect candidate owners, keep those with a merchant wallet.
      const [us, ss] = await Promise.all([
        scan<Row>((f, t) => supabaseAdmin.from("users").select("id").or(`first_name.ilike.%${term}%,last_name.ilike.%${term}%`).order("id").range(f, t)),
        scan<Row>((f, t) => supabaseAdmin.from("stores").select("owner_id").ilike("name", `%${term}%`).not("owner_id", "is", null).order("id").range(f, t)),
      ]);
      truncated = us.truncated || ss.truncated;
      const cand = [...new Set([...us.rows.map((u) => u.id as string), ...ss.rows.map((s) => s.owner_id as string)])];
      const found: Row[] = [];
      for (let i = 0; i < cand.length; i += 100) {
        const { data: ws } = must(await applyWallet(supabaseAdmin.from("blink_wallets").select("id, user_id, balance, held, status, updated_at").eq("role", "merchant").in("user_id", cand.slice(i, i + 100))));
        found.push(...(ws as unknown as Row[]));
      }
      found.sort((x, y) => Number(y.balance) - Number(x.balance) || String(x.id).localeCompare(String(y.id)));
      count = found.length;
      rows = found.slice(from, to + 1);
    } else {
      const res = must(await applyWallet(supabaseAdmin.from("blink_wallets").select("id, user_id, balance, held, status, updated_at", { count: "exact" }).eq("role", "merchant")).order("balance", { ascending: false }).order("id").range(from, to));
      rows = res.data as unknown as Row[];
      count = res.count;
    }
    const uids = rows.map((w) => w.user_id);
    const since = new Date(Date.now() - 30 * 86400_000).toISOString();
    const [mn, st, sent] = await Promise.all([
      names(uids),
      uids.length ? supabaseAdmin.from("stores").select("id, name, owner_id").in("owner_id", uids).then(must) : Promise.resolve({ data: [] as any[] }),
      uids.length
        ? scan<Row>((f, t) => supabaseAdmin.from("flexy_orders").select("merchant_id, price").in("merchant_id", uids).eq("status", "sent").gte("created_at", since).order("created_at", { ascending: false }).order("id").range(f, t))
        : Promise.resolve({ rows: [] as Row[], truncated: false }),
    ]);
    truncated = truncated || sent.truncated;
    const spent = sumBy(sent.rows, (r) => r.merchant_id, (r) => Number(r.price));
    const items = rows.map((w) => ({
      user_id: w.user_id,
      merchant_name: mn.get(w.user_id) ?? null,
      stores: (st.data as Row[]).filter((s) => s.owner_id === w.user_id).map((s) => ({ id: s.id, name: s.name })),
      ...walletOrEmpty(w as any),
      updated_at: w.updated_at,
      flexy_spent_30d: spent[w.user_id]?.amount ?? 0,
    }));
    return { data: { currency: "DZD", ...listResult(items, count, offset), truncated }, rowCount: items.length };
  },
});

// ---------------------------------------------------------------- 7
export const getMerchantWallet = defineTool({
  name: "get_merchant_wallet",
  title: "Get merchant Flexy wallet",
  description:
    "One merchant's Flexy wallet: balance/held/status, stores, and ledger newest first. funding_only=true keeps only funding (online top-ups, staff adjustments); else also flexy purchases/refunds. Plus recent online top-up payments.",
  roles: [...FINANCE_ROLES, "commerce_admin"],
  input: {
    user_id: uuidField("Merchant user id"),
    funding_only: z.boolean().optional(),
    created_from: createdFrom,
    created_to: createdTo,
    limit: limitField,
    offset: offsetField,
  },
  handler: async (a) => {
    const { offset, from, to } = page(a);
    const [stores, wallet] = await Promise.all([
      supabaseAdmin.from("stores").select("id, name").eq("owner_id", a.user_id).order("name").then(must),
      supabaseAdmin.from("blink_wallets").select("id, balance, held, status, frozen_reason").eq("user_id", a.user_id).eq("role", "merchant").maybeSingle().then(must),
    ]);
    if (!(stores.data as unknown[]).length) throw new Error("Merchant not found (no store owned by this user)");
    const mn = await names([a.user_id]);
    const w = wallet.data as Row | null;
    let entries = listResult([] as Row[], 0, 0);
    if (w) {
      const r = dateRange(a.created_from, a.created_to);
      let q = supabaseAdmin.from("blink_wallet_entries").select("id, kind, amount, balance_after, memo, ref_type, ref_id, actor_id, created_at", { count: "exact" }).eq("wallet_id", w.id);
      if (a.funding_only) q = q.in("kind", ["topup_online", "adjustment"]);
      if (r.gte) q = q.gte("created_at", r.gte);
      if (r.lt) q = q.lt("created_at", r.lt);
      const { data, count } = must(await q.order("created_at", { ascending: false }).range(from, to));
      const rows = data as unknown as Row[];
      const an = await names(rows.map((e) => e.actor_id));
      entries = listResult(
        rows.map((e) => ({ id: e.id, kind: e.kind, amount: Number(e.amount), balance_after: Number(e.balance_after), memo: e.memo, ref_type: e.ref_type, ref_id: e.ref_id, actor_name: e.actor_id ? (an.get(e.actor_id) ?? null) : null, created_at: e.created_at })),
        count,
        offset
      );
    }
    const { data: pays } = must(
      await supabaseAdmin
        .from("payments")
        .select("id, status, amount, method, failure_reason, paid_at, created_at, metadata")
        .eq("user_id", a.user_id)
        .eq("purpose", "merchant_wallet_topup")
        .order("created_at", { ascending: false })
        .limit(10)
    );
    return {
      data: {
        currency: "DZD",
        merchant: { user_id: a.user_id, name: mn.get(a.user_id) ?? null, stores: stores.data },
        wallet: { ...walletOrEmpty(w as any), frozen_reason: w?.frozen_reason ?? null, exists: !!w },
        entries,
        recent_online_topups: (pays as unknown as Row[]).map((p) => ({
          id: p.id,
          status: p.status,
          charged: Number(p.amount),
          credit_amount: p.metadata?.credit_amount != null ? Number(p.metadata.credit_amount) : null,
          fees: p.metadata?.fees != null ? Number(p.metadata.fees) : null,
          method: p.method,
          failure_reason: p.failure_reason,
          paid_at: p.paid_at,
          created_at: p.created_at,
        })),
      },
      rowCount: entries.items.length,
    };
  },
});

// ---------------------------------------------------------------- 8
export const posFlexySummary = defineTool({
  name: "pos_flexy_summary",
  title: "POS & Flexy summary",
  description:
    "POS + Flexy numbers for a range (default today, Algiers; optional store_id): POS sales/cancelled/refunds by payment type, Flexy orders by status/kind/operator, failure rate, volume, margin, wallet funding paid (DZD).",
  roles: [...READ_ROLES],
  input: { store_id: uuidField("Limit to one store").optional(), created_from: createdFrom, created_to: createdTo },
  handler: async (a) => {
    const today = new Date(Date.now() + 3600_000).toISOString().slice(0, 10);
    const r = dateRange(a.created_from ?? today, a.created_to ?? (a.created_from ? undefined : today));
    const win = (q: any, col: string) => {
      if (a.store_id) q = q.eq("store_id", a.store_id);
      if (r.gte) q = q.gte(col, r.gte);
      if (r.lt) q = q.lt(col, r.lt);
      return q;
    };
    const [sales, flexy, topups] = await Promise.all([
      scan<PosSaleRow>((f, t) => win(supabaseAdmin.from("pos_sales").select("store_id, total_amount, discount, payment_type, cancelled_at, refund_cash, refund_credit"), "sale_date").order("sale_date").order("id").range(f, t)),
      scan<FlexyRow>((f, t) => win(supabaseAdmin.from("flexy_orders").select("status, kind, operator, face_value, price, provider_amount"), "created_at").order("created_at").order("id").range(f, t)),
      a.store_id
        ? Promise.resolve({ rows: [] as Row[], truncated: false })
        : scan<Row>((f, t) => {
            let q = supabaseAdmin.from("payments").select("amount, metadata").eq("purpose", "merchant_wallet_topup").eq("status", "paid");
            if (r.gte) q = q.gte("created_at", r.gte);
            if (r.lt) q = q.lt("created_at", r.lt);
            return q.order("created_at").order("id").range(f, t) as any;
          }),
    ]);
    return {
      data: {
        currency: "DZD",
        range: { from: r.gte ?? null, to_exclusive: r.lt ?? null },
        pos: posSalesSummary(sales.rows),
        flexy: flexySummary(flexy.rows),
        wallet_funding_online: a.store_id ? null : { paid_count: topups.rows.length, charged: Math.round(topups.rows.reduce((s, p) => s + Number(p.amount), 0) * 100) / 100 },
        truncated: sales.truncated || flexy.truncated || topups.truncated,
      },
      rowCount: 1,
    };
  },
});

// ---------------------------------------------------------------- writes
export const refreshFlexyOrderTool = defineWriteTool({
  name: "refresh_flexy_order",
  title: "Refresh stuck Flexy order",
  description: "Re-ask Chargily Pro about a pending/unknown Flexy order and settle it (sent, or failed with the merchant refunded to the wallet). Same as the dashboard Refresh button.",
  roles: ["finance_admin"],
  destructive: true,
  idempotent: true,
  input: { order_id: uuidField("Flexy order id") },
  preview: async (a) => {
    if (!flexyEnabled()) throw new Error("Flexy is not configured on this server");
    const o = await loadFlexyOrderForStaff(a.order_id);
    if (!o) throw new Error("Flexy order not found");
    if (!isOpenFlexyStatus(o.status)) throw new Error(`Order is already ${o.status}; only pending/unknown orders can be refreshed`);
    return {
      current: { order_id: o.id, status: o.status, kind: o.kind, operator: o.operator, price: Number(o.price), created_at: o.created_at },
      would: { action: "Ask Chargily Pro for the order result and settle it" },
      side_effects: ["a failed/rejected/expired result refunds the merchant wallet (ledger entry flexy_refund)", "a delivered result marks it sent"],
    };
  },
  apply: async (a) => {
    const current = await loadFlexyOrderForStaff(a.order_id);
    if (!current) throw new Error("Flexy order not found");
    if (!isOpenFlexyStatus(current.status)) throw new Error(`Order is already ${current.status}; nothing to refresh`);
    const res = await staffRefreshFlexyOrder(a.order_id);
    if (!res.ok) throw new Error(res.status === 404 ? "Flexy order not found" : "Flexy is not configured on this server");
    if (!isOpenFlexyStatus(res.before.status)) throw new Error(`Order is already ${res.before.status}; nothing to refresh`);
    return { data: { order_id: res.after.id, before: res.before.status, after: res.after.status, error_code: res.after.error_code }, rowCount: 1 };
  },
});

export const adjustMerchantWalletTool = defineWriteTool({
  name: "adjust_merchant_wallet",
  title: "Adjust merchant Flexy wallet",
  description: "Credit (+) or debit (-) a merchant's Flexy wallet by a signed DZD amount, e.g. cash/transfer received. Ledger kind adjustment + finance audit; finance_admin limited by the adjust limit and cannot go below 0.",
  roles: ["finance_admin"],
  destructive: true,
  input: { user_id: uuidField("Merchant user id"), amount: adjustAmountSchema.describe("Signed DZD, non-zero: + credit, - debit") },
  preview: async (a, ctx) => {
    const c = await checkMerchantAdjust({ actor: ctx.user, userId: a.user_id, amount: a.amount, reason: a.reason });
    if (!c.ok) throw new Error(c.body.error);
    const frozen = frozenAdjustRefusal(c.frozen);
    if (frozen) throw new Error(frozen);
    return {
      current: { balance: c.balance, frozen: c.frozen },
      would: { amount: a.amount, balance_after: Math.round((c.balance + a.amount) * 100) / 100, kind: "adjustment" },
      limit: ctx.user.staff_role === "super_admin" ? null : c.limit,
      side_effects: ["wallet ledger entry", "finance_audit_events row merchant_wallet.adjust"],
    };
  },
  apply: async (a, ctx) => {
    const res = await adjustMerchantWallet({ actor: ctx.user, userId: a.user_id, amount: a.amount, reason: a.reason });
    if (!res.ok) throw new Error(res.body.error);
    return { data: { user_id: a.user_id, amount: a.amount, balance: res.balance, entry_id: res.entry_id }, rowCount: 1 };
  },
});

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const POS_TOOLS: ToolDef<any>[] = [
  listPosStores,
  listPosSales,
  getPosSale,
  listFlexyOrders,
  getFlexyOrder,
  listMerchantWallets,
  getMerchantWallet,
  posFlexySummary,
  refreshFlexyOrderTool,
  adjustMerchantWalletTool,
];
