// GET /pos/search — one query across the store's products, packs, customers, sales, online
// orders, repairs, suppliers, purchase orders and expenses. Pure rules: src/lib/pos-search.ts.
import { orderRef } from "../../../lib/pos-search";
import {
  asFuzzy,
  buildIlikeOr,
  buildInOr,
  customerHit,
  CUSTOMER_SEARCH_COLUMNS,
  detectIntent,
  expenseHit,
  EXPENSE_SEARCH_COLUMNS,
  FUZZY_MIN_QUERY_LENGTH,
  FUZZY_TRIGGER_BELOW,
  fuzzyMatches,
  HITS_PER_GROUP,
  HITS_PER_GROUP_FILTERED,
  isTooShort,
  joinOr,
  kindsForIntent,
  likeTerms,
  mergeHits,
  ORDER_SEARCH_COLUMNS,
  orderHit,
  PACK_SEARCH_COLUMNS,
  packHit,
  parseKinds,
  poRef,
  PO_SEARCH_COLUMNS,
  PRODUCT_SEARCH_COLUMNS,
  productHit,
  purchaseOrderHit,
  rankHit,
  REPAIR_SEARCH_COLUMNS,
  repairHit,
  resolveKinds,
  SALE_SEARCH_COLUMNS,
  saleHit,
  SEARCH_KINDS,
  sortByRank,
  SUPPLIER_SEARCH_COLUMNS,
  supplierHit,
  type SearchHit,
  type SearchIntent,
  type SearchKind,
} from "../../../lib/pos-search";
import { normalizeSearch } from "../../../lib/search-normalize";
import { supabaseAdmin } from "../../../lib/supabase";
import { getPos, requirePosRole } from "../../../middleware/pos-auth";
import { bearer, createRoute, errorResponses, json, router } from "../../../openapi";
import { PosSearchResponse, posSearchQuery } from "../../../validators/pos-search";
import { fetchAll } from "../catalog/shared";
import { effective, type PermStaff } from "../../../lib/pos-permissions";
import { CANDIDATE_CAP, cached, roleOf, staffOf } from "./shared";

const app = router();

/** Rows fetched per ilike query before ranking in TS. */
const ILIKE_LIMIT = 60;
/** Recent online orders / purchase orders scanned in TS (their ref is an id prefix PostgREST cannot ilike). */
const RECENT_SCAN = 300;

type Found = { hits: SearchHit[]; exact: SearchHit | null };
const none: Found = { hits: [], exact: null };

interface Ctx {
  storeId: string;
  staffId: string | null;
  role: ReturnType<typeof roleOf>;
  staff: PermStaff | null;
  intent: SearchIntent;
  cap: number;
  /** Terms for ilike (raw + normalised spelling, or the phone key for a phone intent). */
  terms: string[];
}

const db = supabaseAdmin;
const fail = (e: { message: string } | null) => {
  if (e) throw new Error(e.message);
};
const rank = (text: string, fields: Array<string | null | undefined>) => rankHit(text, fields);
const finish = <R>(rows: R[], ctx: Ctx, fields: (r: R) => Array<string | null | undefined>, label: (r: R) => string, build: (r: R) => SearchHit) =>
  sortByRank(rows, (r) => rank(ctx.intent.text, fields(r)), label).slice(0, ctx.cap).map(build);
const wantsFuzzy = (ctx: Ctx, found: number) =>
  found < FUZZY_TRIGGER_BELOW && ctx.intent.text.length >= FUZZY_MIN_QUERY_LENGTH && ctx.intent.type === "text";

// ─── Products ────────────────────────────────────────────────────────
async function searchProducts(ctx: Ctx): Promise<Found> {
  const { storeId, intent } = ctx;
  let exact: SearchHit | null = null;
  const barcodeIds: string[] = [];

  if (intent.barcode) {
    const [{ data: codes }, { data: direct }] = await Promise.all([
      db.from("pos_barcodes").select("product_id").eq("store_id", storeId).eq("code", intent.barcode).limit(5),
      db.from("store_products").select(PRODUCT_SEARCH_COLUMNS).eq("store_id", storeId).eq("barcode", intent.barcode).limit(5),
    ]);
    const ids = (codes ?? []).map((r: any) => r.product_id as string);
    const extra = ids.length ? (await db.from("store_products").select(PRODUCT_SEARCH_COLUMNS).eq("store_id", storeId).in("id", ids)).data ?? [] : [];
    const first = [...((direct ?? []) as any[]), ...(extra as any[])][0];
    if (first) exact = productHit(first);
  }
  if (intent.type === "phone" && !intent.barcode) return none;

  const textTerms = intent.type === "phone" ? [intent.barcode ?? ""] : ctx.terms;
  const digitsOnly = /^\d{4,}$/.test(intent.text);
  if (digitsOnly || intent.barcode) {
    const { data } = await db.from("pos_barcodes").select("product_id").eq("store_id", storeId).ilike("code", `%${intent.text.replace(/\D/g, "")}%`).limit(50);
    barcodeIds.push(...(data ?? []).map((r: any) => r.product_id as string));
  }
  const or = joinOr(buildIlikeOr(["title", "brand", "barcode"], textTerms), buildInOr("id", barcodeIds));
  let rows: any[] = [];
  if (or) {
    const { data, error } = await db.from("store_products").select(PRODUCT_SEARCH_COLUMNS).eq("store_id", storeId).or(or).limit(ILIKE_LIMIT);
    fail(error);
    rows = data ?? [];
  }
  let hits = finish(rows, ctx, (r) => [r.title, r.brand, r.barcode], (r) => r.title, productHit);
  if (wantsFuzzy(ctx, hits.length)) hits = mergeHits(hits, await fuzzyProducts(ctx), ctx.cap);
  return { hits, exact };
}
async function fuzzyProducts(ctx: Ctx): Promise<SearchHit[]> {
  const rows = await cached(`${ctx.storeId}:product`, () =>
    fetchAll<any>((f, t) => db.from("store_products").select(PRODUCT_SEARCH_COLUMNS).eq("store_id", ctx.storeId).order("id").range(f, t) as any, CANDIDATE_CAP)
  );
  return fuzzyMatches(ctx.intent.text, rows.map((r) => ({ item: r, fields: [r.title, r.brand] })))
    .slice(0, ctx.cap)
    .map((m) => asFuzzy(productHit(m.item)));
}

// ─── Packs ───────────────────────────────────────────────────────────
async function packNames(rows: any[]): Promise<Map<string, string>> {
  const ids = [...new Set(rows.flatMap((r) => (Array.isArray(r.items) ? r.items : []).map((i: any) => i.product_id as string)))].slice(0, 100);
  const out = new Map<string, string>();
  if (!ids.length) return out;
  const { data } = await db.from("store_products").select("id,title").in("id", ids);
  for (const p of (data ?? []) as any[]) out.set(p.id, p.title);
  return out;
}
async function searchPacks(ctx: Ctx): Promise<Found> {
  const or = buildIlikeOr(["name", "description"], ctx.terms);
  let rows: any[] = [];
  if (or) {
    const { data, error } = await db.from("store_packs").select(PACK_SEARCH_COLUMNS).eq("store_id", ctx.storeId).or(or).limit(ILIKE_LIMIT);
    fail(error);
    rows = data ?? [];
  }
  rows = sortByRank(rows, (r) => rank(ctx.intent.text, [r.name, r.description]), (r) => r.name).slice(0, ctx.cap);
  let fuzzyRows: any[] = [];
  if (wantsFuzzy(ctx, rows.length)) {
    const all = await cached(`${ctx.storeId}:pack`, () =>
      fetchAll<any>((f, t) => db.from("store_packs").select(PACK_SEARCH_COLUMNS).eq("store_id", ctx.storeId).order("id").range(f, t) as any, CANDIDATE_CAP)
    );
    fuzzyRows = fuzzyMatches(ctx.intent.text, all.map((r) => ({ item: r, fields: [r.name] }))).map((m) => m.item);
  }
  const seen = new Set(rows.map((r) => r.id));
  const extra = fuzzyRows.filter((r) => !seen.has(r.id)).slice(0, Math.max(0, ctx.cap - rows.length));
  const names = await packNames([...rows, ...extra]);
  return { hits: [...rows.map((r) => packHit(r, names)), ...extra.map((r) => asFuzzy(packHit(r, names)))], exact: null };
}

// ─── Customers ───────────────────────────────────────────────────────
async function searchCustomers(ctx: Ctx): Promise<Found> {
  const { storeId, intent } = ctx;
  const or = joinOr(
    buildIlikeOr(["name", "phone", "email"], ctx.terms),
    intent.phoneKey && /^\d{9}$/.test(intent.phoneKey) ? `phone_key.eq.${intent.phoneKey}` : null
  );
  let rows: any[] = [];
  if (or) {
    const { data, error } = await db.from("pos_customers").select(CUSTOMER_SEARCH_COLUMNS).eq("store_id", storeId).or(or).limit(ILIKE_LIMIT);
    fail(error);
    rows = data ?? [];
  }
  const exactRow = intent.phoneKey ? rows.find((r) => r.phone_key === intent.phoneKey) : undefined;
  let hits = finish(rows, ctx, (r) => [r.name, r.phone, r.email], (r) => r.name, customerHit);
  if (wantsFuzzy(ctx, hits.length)) {
    const all = await cached(`${storeId}:customer`, () =>
      fetchAll<any>((f, t) => db.from("pos_customers").select(CUSTOMER_SEARCH_COLUMNS).eq("store_id", storeId).order("id").range(f, t) as any, CANDIDATE_CAP)
    );
    const fz = fuzzyMatches(intent.text, all.map((r) => ({ item: r, fields: [r.name] }))).slice(0, ctx.cap).map((m) => asFuzzy(customerHit(m.item)));
    hits = mergeHits(hits, fz, ctx.cap);
  }
  return { hits, exact: exactRow ? customerHit(exactRow) : null };
}

// ─── Sales ───────────────────────────────────────────────────────────
async function customerNames(ids: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const uniq = [...new Set(ids.filter(Boolean))];
  if (!uniq.length) return out;
  const { data } = await db.from("pos_customers").select("id,name").in("id", uniq);
  for (const c of (data ?? []) as any[]) out.set(c.id, c.name);
  return out;
}
async function searchSales(ctx: Ctx): Promise<Found> {
  const { storeId, intent } = ctx;
  const term = intent.ref ?? null;
  const terms = term ? [term] : ctx.terms;
  // Sales of customers whose name matches.
  let customerIds: string[] = [];
  if (!term && intent.text.length >= 2 && !/^\d+$/.test(intent.text)) {
    const cor = buildIlikeOr(["name"], terms);
    if (cor) {
      const { data } = await db.from("pos_customers").select("id").eq("store_id", storeId).or(cor).limit(30);
      customerIds = (data ?? []).map((r: any) => r.id);
    }
  }
  const or = joinOr(buildIlikeOr(["receipt_no"], terms), buildInOr("customer_id", customerIds));
  if (!or) return none;
  let q = db.from("pos_sales").select(SALE_SEARCH_COLUMNS).eq("store_id", storeId).or(or);
  // A cashier only ever sees the sales they rang up themselves (as GET /pos/sales).
  if (ctx.staff && !effective(ctx.staff, "sales_history") && ctx.staffId) q = q.eq("staff_id", ctx.staffId);
  const { data, error } = await q.order("sale_date", { ascending: false }).limit(ILIKE_LIMIT);
  fail(error);
  const rows = (data ?? []) as any[];
  const names = await customerNames(rows.map((r) => r.customer_id));
  const label = (r: any) => r.receipt_no;
  const sorted = sortByRank(rows, (r) => rank(term ?? intent.text, [r.receipt_no]) || (r.customer_id && customerIds.includes(r.customer_id) ? 1 : 0), label);
  const exactRow = term ? sorted.find((r) => normalizeSearch(r.receipt_no) === term) : undefined;
  return {
    hits: sorted.slice(0, ctx.cap).map((r) => saleHit(r, names.get(r.customer_id))),
    exact: exactRow ? saleHit(exactRow, names.get(exactRow.customer_id)) : null,
  };
}

// ─── Online orders (ref = id prefix, so scanned in TS) ───────────────
async function searchOrders(ctx: Ctx): Promise<Found> {
  const { storeId, intent } = ctx;
  const rows = await cached(
    `${storeId}:orders`,
    async () => {
      const { data, error } = await db.from("orders").select(ORDER_SEARCH_COLUMNS).eq("store_id", storeId).order("created_at", { ascending: false }).limit(RECENT_SCAN);
      fail(error);
      const orders = (data ?? []) as any[];
      const ids = [...new Set(orders.map((o) => o.customer_id as string).filter(Boolean))];
      const users = new Map<string, { name: string; phone: string }>();
      if (ids.length) {
        const { data: us } = await db.from("users").select("id,first_name,last_name,phone_number").in("id", ids);
        for (const u of (us ?? []) as any[]) users.set(u.id, { name: [u.first_name, u.last_name].filter(Boolean).join(" "), phone: u.phone_number ?? "" });
      }
      return orders.map((o) => ({ ...o, _name: users.get(o.customer_id)?.name ?? "", _phone: users.get(o.customer_id)?.phone ?? "" }));
    },
    15_000
  );
  const text = intent.ref ?? intent.text;
  const digits = intent.phoneKey ?? intent.text.replace(/\D/g, "");
  const scored = rows
    .map((o) => {
      const ref = normalizeSearch(orderRef(o.id).slice(1));
      let r = rank(text, [ref, o._name]);
      if (intent.phoneKey && o._phone.replace(/\D/g, "").endsWith(intent.phoneKey)) r = Math.max(r, 3);
      else if (!intent.phoneKey && digits.length >= 4 && o._phone.replace(/\D/g, "").includes(digits)) r = Math.max(r, 1);
      return { o, r, ref };
    })
    .filter((x) => x.r > 0);
  const sorted = scored.sort((a, b) => b.r - a.r || (a.o.created_at < b.o.created_at ? 1 : -1));
  const exact = intent.ref ? sorted.find((x) => x.ref === intent.ref) : undefined;
  return {
    hits: sorted.slice(0, ctx.cap).map((x) => orderHit(x.o, x.o._name)),
    exact: exact ? orderHit(exact.o, exact.o._name) : null,
  };
}

// ─── Repairs ─────────────────────────────────────────────────────────
async function searchRepairs(ctx: Ctx): Promise<Found> {
  const { storeId, intent } = ctx;
  const ticket = /^\d{1,9}$/.test(intent.ref ?? intent.text) ? Number(intent.ref ?? intent.text) : null;
  const cols = intent.type === "ref" ? [] : intent.type === "phone" ? ["customer_phone"] : ["customer_name", "customer_phone", "device_model", "imei"];
  const or = joinOr(buildIlikeOr(cols, ctx.terms), ticket != null && ticket > 0 ? `ticket_number.eq.${ticket}` : null);
  if (!or) return none;
  const { data, error } = await db.from("pos_repair_jobs").select(REPAIR_SEARCH_COLUMNS).eq("store_id", storeId).or(or).order("ticket_number", { ascending: false }).limit(ILIKE_LIMIT);
  fail(error);
  const rows = (data ?? []) as any[];
  const exactRow = intent.ref && ticket != null ? rows.find((r) => r.ticket_number === ticket) : undefined;
  return {
    hits: finish(rows, ctx, (r) => [String(r.ticket_number), r.device_model, r.customer_name, r.customer_phone, r.imei], (r) => r.device_model ?? "", repairHit),
    exact: exactRow ? repairHit(exactRow) : null,
  };
}

// ─── Suppliers ───────────────────────────────────────────────────────
async function searchSuppliers(ctx: Ctx): Promise<Found> {
  const { storeId, intent } = ctx;
  const cols = intent.type === "phone" ? ["phone"] : ["name", "contact_name", "phone", "email"];
  const or = buildIlikeOr(cols, ctx.terms);
  let rows: any[] = [];
  if (or) {
    const { data, error } = await db.from("pos_suppliers").select(SUPPLIER_SEARCH_COLUMNS).eq("store_id", storeId).or(or).limit(ILIKE_LIMIT);
    fail(error);
    rows = data ?? [];
  }
  let hits = finish(rows, ctx, (r) => [r.name, r.contact_name, r.phone, r.email], (r) => r.name, supplierHit);
  if (wantsFuzzy(ctx, hits.length)) {
    const all = await cached(`${storeId}:supplier`, () =>
      fetchAll<any>((f, t) => db.from("pos_suppliers").select(SUPPLIER_SEARCH_COLUMNS).eq("store_id", storeId).order("id").range(f, t) as any, CANDIDATE_CAP)
    );
    const fz = fuzzyMatches(intent.text, all.map((r) => ({ item: r, fields: [r.name, r.contact_name] }))).slice(0, ctx.cap).map((m) => asFuzzy(supplierHit(m.item)));
    hits = mergeHits(hits, fz, ctx.cap);
  }
  return { hits, exact: null };
}

// ─── Purchase orders (ref = id prefix, scanned in TS) ────────────────
async function searchPurchaseOrders(ctx: Ctx): Promise<Found> {
  const { storeId, intent } = ctx;
  const rows = await cached(
    `${storeId}:po`,
    async () => {
      const { data, error } = await db.from("pos_purchase_orders").select(PO_SEARCH_COLUMNS).eq("store_id", storeId).order("order_date", { ascending: false }).limit(RECENT_SCAN);
      fail(error);
      const pos = (data ?? []) as any[];
      const ids = [...new Set(pos.map((p) => p.supplier_id as string))];
      const names = new Map<string, string>();
      if (ids.length) {
        const { data: ss } = await db.from("pos_suppliers").select("id,name").in("id", ids);
        for (const s of (ss ?? []) as any[]) names.set(s.id, s.name);
      }
      return pos.map((p) => ({ ...p, _supplier: names.get(p.supplier_id) ?? "" }));
    },
    15_000
  );
  const text = intent.ref ?? intent.text;
  const scored = rows
    .map((p) => ({ p, ref: normalizeSearch(poRef(p.id)), r: 0 }))
    .map((x) => ({ ...x, r: rank(text, [x.ref, x.p._supplier, x.p.notes]) }))
    .filter((x) => x.r > 0)
    .sort((a, b) => b.r - a.r || (a.p.order_date < b.p.order_date ? 1 : -1));
  const exact = intent.ref ? scored.find((x) => x.ref === intent.ref) : undefined;
  return {
    hits: scored.slice(0, ctx.cap).map((x) => purchaseOrderHit(x.p, x.p._supplier)),
    exact: exact ? purchaseOrderHit(exact.p, exact.p._supplier) : null,
  };
}

// ─── Expenses ────────────────────────────────────────────────────────
async function searchExpenses(ctx: Ctx): Promise<Found> {
  const { storeId, intent } = ctx;
  if (intent.type !== "text") return none;
  let categoryIds: string[] = [];
  const cor = buildIlikeOr(["name"], ctx.terms);
  if (cor) {
    const { data } = await db.from("pos_expense_categories").select("id").eq("store_id", storeId).or(cor).limit(20);
    categoryIds = (data ?? []).map((r: any) => r.id);
  }
  const or = joinOr(buildIlikeOr(["description", "person_name"], ctx.terms), buildInOr("category_id", categoryIds));
  if (!or) return none;
  const { data, error } = await db.from("pos_expenses").select(EXPENSE_SEARCH_COLUMNS).eq("store_id", storeId).or(or).order("expense_date", { ascending: false }).limit(ILIKE_LIMIT);
  fail(error);
  const rows = (data ?? []) as any[];
  return { hits: finish(rows, ctx, (r) => [r.description, r.person_name, r.category?.name], (r) => r.description, expenseHit), exact: null };
}

const SEARCHERS: Record<SearchKind, (ctx: Ctx) => Promise<Found>> = {
  product: searchProducts,
  pack: searchPacks,
  customer: searchCustomers,
  sale: searchSales,
  order: searchOrders,
  repair: searchRepairs,
  supplier: searchSuppliers,
  purchase_order: searchPurchaseOrders,
  expense: searchExpenses,
};

/** Which exact hit wins as the top hit: barcode, then phone, then ref (sale, repair, order, PO). */
const TOP_ORDER: SearchKind[] = ["product", "customer", "sale", "repair", "order", "purchase_order"];

const route = createRoute({
  method: "get",
  path: "/",
  operationId: "posSearch",
  tags: ["pos"],
  summary: "Global POS search (products, packs, customers, sales, orders, repairs, suppliers, purchase orders, expenses)",
  security: bearer,
  middleware: [requirePosRole("manager", "cashier", "repair")] as const,
  request: { query: posSearchQuery },
  responses: { 200: json(PosSearchResponse), 401: errorResponses[401], 403: errorResponses[403] },
});

app.openapi(route, async (c) => {
  const { storeId, staff } = getPos(c);
  const { q, kinds } = c.req.valid("query");
  const role = roleOf(c);
  const who = staffOf(c);
  const intent = detectIntent(q);
  const empty = { q: q.slice(0, 100), intent: intent.type, top: null, groups: [] };
  if (isTooShort(intent)) return c.json(empty, 200);

  let kindList = resolveKinds(who, intent.filter, parseKinds(kinds));
  const byIntent = kindsForIntent(intent);
  if (byIntent) kindList = kindList.filter((k) => byIntent.includes(k));
  // A barcode is also looked up in products even when the digits read as a phone number.
  if (intent.barcode && !kindList.includes("product") && resolveKinds(who, intent.filter, parseKinds(kinds)).includes("product")) kindList.unshift("product");
  if (!kindList.length) return c.json(empty, 200);

  const terms = intent.type === "phone" && intent.phoneKey ? [intent.phoneKey] : intent.ref ? [intent.ref] : likeTerms(intent.raw);
  const ctx: Ctx = {
    storeId,
    staffId: staff?.id ?? null,
    role,
    staff: who,
    intent,
    cap: intent.filter ? HITS_PER_GROUP_FILTERED : HITS_PER_GROUP,
    terms,
  };
  const settled = await Promise.all(
    kindList.map(async (kind) => {
      try {
        return [kind, await SEARCHERS[kind](ctx)] as const;
      } catch (e) {
        console.error(`[pos search] ${kind}:`, e instanceof Error ? e.message : e);
        return [kind, none] as const;
      }
    })
  );
  const found = new Map<SearchKind, Found>(settled);

  let top: SearchHit | null = null;
  if (intent.barcode || intent.phoneKey || intent.ref) {
    for (const k of TOP_ORDER) {
      const ex = found.get(k)?.exact;
      if (ex) {
        top = ex;
        break;
      }
    }
  }
  const groups = SEARCH_KINDS.flatMap((kind) => {
    const f = found.get(kind);
    if (!f) return [];
    const hits = top && top.kind === kind ? f.hits.filter((h) => h.id !== top!.id) : f.hits;
    return hits.length ? [{ kind, hits }] : [];
  });
  return c.json({ q: q.slice(0, 100), intent: intent.type, top, groups }, 200);
});

export default app;
