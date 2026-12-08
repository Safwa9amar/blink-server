// Blink POS global search — pure rules (no I/O): intent detection, ranking, trigram fuzzy
// matching, a safe PostgREST `or()` builder and the per-kind hit builders. The route is
// routes/pos/search; the contract is safwanPos docs/superpowers/specs/2026-11-30-pos-global-search-design.md.
import type { PosStaffRole } from "./pos-auth";
import { keyAllowed, type PermissionKey, type PermStaff } from "./pos-permissions";
import { normalizeSearch } from "./search-normalize";

export const SEARCH_KINDS = [
  "product",
  "pack",
  "customer",
  "sale",
  "order",
  "repair",
  "supplier",
  "purchase_order",
  "expense",
] as const;
export type SearchKind = (typeof SEARCH_KINDS)[number];
export const isSearchKind = (v: string): v is SearchKind => (SEARCH_KINDS as readonly string[]).includes(v);

export const MAX_QUERY_LENGTH = 100;
export const MIN_TEXT_LENGTH = 2;
export const HITS_PER_GROUP = 5;
export const HITS_PER_GROUP_FILTERED = 12;
export const FUZZY_THRESHOLD = 0.35;
/** The ilike pass found fewer than this many hits -> try the fuzzy pass. */
export const FUZZY_TRIGGER_BELOW = 3;
export const FUZZY_MIN_QUERY_LENGTH = 3;

// ─── Intents ─────────────────────────────────────────────────────────

/** Prefix filters: `p:` products, `k:` packs, `c:` customers, `s:` sales, `o:` orders, `r:` repairs, `f:` suppliers + POs, `e:` expenses. */
export const PREFIX_FILTERS: Record<string, readonly SearchKind[]> = {
  p: ["product"],
  k: ["pack"],
  c: ["customer"],
  s: ["sale"],
  o: ["order"],
  r: ["repair"],
  f: ["supplier", "purchase_order"],
  e: ["expense"],
};

export type IntentType = "barcode" | "phone" | "ref" | "text";

export interface SearchIntent {
  /** The most specific intent; `text` when nothing special matched. */
  type: IntentType;
  /** Normalised query with any prefix filter removed (<= 100 chars). */
  text: string;
  /** The user's own spelling (trimmed, prefix removed): ilike is accent-sensitive, so both are tried. */
  raw: string;
  /** Kinds the prefix filter narrows to, or null. */
  filter: readonly SearchKind[] | null;
  /** Digits-only 8-14 query (a barcode candidate; also set when the intent is phone). */
  barcode: string | null;
  /** Last 9 digits of an Algerian mobile number. */
  phoneKey: string | null;
  /** `#ref` / bare reference token (lower-case, no `#`). */
  ref: string | null;
}

const PREFIX_RE = /^([pkcsorfe]):\s*(.*)$/;
const PHONE_RE = /^(?:\+?213|00213|0)([5-7]\d{8})$/;
const BARCODE_RE = /^\d{8,14}$/;
const HASH_REF_RE = /^#([a-z0-9][a-z0-9-]*)$/;
const BARE_REF_RE = /^(?=.*\d)[a-z0-9-]+$/;

export function detectIntent(q: string): SearchIntent {
  const capped = (q ?? "").slice(0, MAX_QUERY_LENGTH);
  let text = normalizeSearch(capped);
  let raw = capped.replace(/\s+/g, " ").trim();
  let filter: readonly SearchKind[] | null = null;
  let prefix: string | null = null;
  const m = PREFIX_RE.exec(text);
  if (m) {
    prefix = m[1];
    filter = PREFIX_FILTERS[m[1]];
    text = m[2].trim();
    raw = raw.replace(/^\S\s*:\s*/, "");
  }
  const out: SearchIntent = { type: "text", text, raw, filter, barcode: null, phoneKey: null, ref: null };

  // Phones are typed with spaces / dots / dashes: "+213 555 12 34 56", "0555-12-34-56".
  const compact = text.replace(/[\s.\-()]/g, "");
  const phone = PHONE_RE.exec(compact);
  if (phone) {
    out.phoneKey = phone[1];
    out.type = "phone";
  }
  if (BARCODE_RE.test(text)) {
    out.barcode = text;
    if (out.type === "text") out.type = "barcode";
  }
  if (out.type === "text") {
    const hash = HASH_REF_RE.exec(text);
    if (hash) {
      out.ref = hash[1];
      out.type = "ref";
    } else if (prefix && "sor".includes(prefix) && BARE_REF_RE.test(text)) {
      out.ref = text;
      out.type = "ref";
    }
  }
  return out;
}

// ─── Ranking ─────────────────────────────────────────────────────────

export const RANK = { none: 0, contains: 1, wordStart: 2, startsWith: 3, exact: 4 } as const;

const scoreOne = (q: string, field: string): number => {
  if (!q || !field) return RANK.none;
  if (field === q) return RANK.exact;
  if (field.startsWith(q)) return RANK.startsWith;
  if (field.includes(` ${q}`)) return RANK.wordStart;
  if (field.includes(q)) return RANK.contains;
  return RANK.none;
};

/**
 * exact (4) > starts-with (3) > word-starts-with (2) > contains (1) > no match (0).
 * Best score over `fields`. A multi-word query that is not a phrase of a field still
 * matches when every word is found in the fields (word-start when all are word starts).
 */
export function rankHit(query: string, fields: ReadonlyArray<string | null | undefined>): number {
  const q = normalizeSearch(query);
  if (!q) return RANK.none;
  const fs = fields.map((f) => normalizeSearch(f ?? "")).filter(Boolean);
  let best = 0;
  for (const f of fs) best = Math.max(best, scoreOne(q, f));
  if (best > 0) return best;
  const words = q.split(" ").filter(Boolean);
  if (words.length < 2) return RANK.none;
  const joined = fs.join(" ");
  if (!words.every((w) => joined.includes(w))) return RANK.none;
  return words.every((w) => joined.startsWith(w) || joined.includes(` ${w}`)) ? RANK.wordStart : RANK.contains;
}

/** Sort hits by rank desc, then primary field alphabetically; stable. */
export function sortByRank<T>(items: T[], rank: (t: T) => number, label: (t: T) => string): T[] {
  return items
    .map((t, i) => ({ t, i, r: rank(t), l: normalizeSearch(label(t)) }))
    .sort((a, b) => b.r - a.r || (a.l < b.l ? -1 : a.l > b.l ? 1 : a.i - b.i))
    .map((x) => x.t);
}

// ─── Trigram similarity (pg_trgm style) ──────────────────────────────

function trigrams(s: string): Set<string> {
  const out = new Set<string>();
  for (const word of s.split(" ")) {
    if (!word) continue;
    const padded = `  ${word} `;
    for (let i = 0; i + 3 <= padded.length; i++) out.add(padded.slice(i, i + 3));
  }
  return out;
}

/** Jaccard similarity of the two strings' trigram sets (0..1), after normalisation. */
export function trigramSimilarity(a: string, b: string): number {
  const ta = trigrams(normalizeSearch(a));
  const tb = trigrams(normalizeSearch(b));
  if (!ta.size || !tb.size) return 0;
  let inter = 0;
  for (const t of ta) if (tb.has(t)) inter++;
  return inter / (ta.size + tb.size - inter);
}

/** Best similarity of `query` against one field: the whole field, or (word-wise) its closest word. */
export function fieldSimilarity(query: string, field: string): number {
  const q = normalizeSearch(query);
  const f = normalizeSearch(field);
  if (!q || !f) return 0;
  const whole = trigramSimilarity(q, f);
  const qWords = q.split(" ").filter(Boolean);
  const fWords = f.split(" ").filter(Boolean);
  // Every query word against its closest field word, averaged ("ifone 13" ~ "iphone 13 pro").
  const perWord =
    qWords.reduce((sum, qw) => sum + Math.max(0, ...fWords.map((fw) => trigramSimilarity(qw, fw))), 0) / qWords.length;
  return Math.max(whole, perWord);
}

export interface FuzzyCandidate<T> {
  item: T;
  fields: ReadonlyArray<string | null | undefined>;
}

/** Candidates scoring >= threshold on any field, best first. */
export function fuzzyMatches<T>(
  query: string,
  candidates: ReadonlyArray<FuzzyCandidate<T>>,
  threshold = FUZZY_THRESHOLD
): Array<{ item: T; score: number }> {
  const q = normalizeSearch(query);
  if (!q) return [];
  const out: Array<{ item: T; score: number }> = [];
  for (const c of candidates) {
    let score = 0;
    for (const f of c.fields) if (f) score = Math.max(score, fieldSimilarity(q, f));
    if (score >= threshold) out.push({ item: c.item, score });
  }
  return out.sort((a, b) => b.score - a.score);
}

// ─── Safe PostgREST filters ──────────────────────────────────────────

/** Strip every character that is syntax in a PostgREST `or()` list or a LIKE pattern. */
export function sanitizeTerm(s: string): string {
  return s
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/[,()*%\\"':;_&|<>=!{}\[\]]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_QUERY_LENGTH);
}

/** The raw and the normalised spelling of the query (deduped, sanitised, non-empty): ilike is accent-sensitive. */
export function likeTerms(raw: string): string[] {
  const terms = new Set<string>();
  for (const t of [raw, normalizeSearch(raw)]) {
    const s = sanitizeTerm(t);
    if (s) terms.add(s);
  }
  return [...terms];
}

const COLUMN_RE = /^[a-z_][a-z0-9_]*$/;

/**
 * `col.ilike.*term*,col2.ilike.*term*,…` for `.or()`. Columns must be identifiers (programmer
 * input); terms are sanitised, never interpolated raw. Returns null when there is nothing to match.
 */
export function buildIlikeOr(columns: readonly string[], rawTerms: readonly string[]): string | null {
  const terms = [...new Set(rawTerms.map(sanitizeTerm).filter(Boolean))];
  if (!terms.length) return null;
  const parts: string[] = [];
  for (const col of columns) {
    if (!COLUMN_RE.test(col)) throw new Error(`buildIlikeOr: bad column ${col}`);
    for (const t of terms) parts.push(`${col}.ilike.*${t}*`);
  }
  return parts.length ? parts.join(",") : null;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** `col.in.(id,id)` for `.or()`; non-uuid ids are dropped. Null when empty. */
export function buildInOr(column: string, ids: readonly string[]): string | null {
  if (!COLUMN_RE.test(column)) throw new Error(`buildInOr: bad column ${column}`);
  const ok = [...new Set(ids.filter((i) => UUID_RE.test(i)))];
  return ok.length ? `${column}.in.(${ok.join(",")})` : null;
}
export const joinOr = (...parts: Array<string | null>) => parts.filter(Boolean).join(",") || null;

// ─── Hits ────────────────────────────────────────────────────────────

export type SearchAction = "add_to_till" | "record_payment" | "reprint";

export interface SearchHit {
  kind: SearchKind;
  id: string;
  title: string;
  subtitle: string;
  ref?: string;
  status?: string;
  amount?: number;
  image?: string;
  fuzzy?: boolean;
  href: string;
  actions: SearchAction[];
}

/** Same as routes/merchant/shared.ts `orderRef` (kept local so this file has no route imports). */
export const orderRef = (id: string) => `#${id.replace(/-/g, "").slice(0, 6).toUpperCase()}`;

const num = (v: unknown): number => {
  const n = Number(v ?? 0);
  return Number.isFinite(n) ? n : 0;
};
const join = (...xs: Array<string | null | undefined | false>) => xs.filter((x): x is string => !!x && x.trim() !== "").join(" · ");
const day = (v: string | null | undefined) => (v ? String(v).slice(0, 10) : "");
const withQuery = (path: string, key: string, id: string) => `${path}?${key}=${encodeURIComponent(id)}`;

/** Real POS routes (safwanPos src/app). Detail pages exist for customers, repairs and suppliers only. */
export const hrefs = {
  product: (id: string) => withQuery("/inventory", "product", id),
  pack: (id: string) => withQuery("/packs", "pack", id),
  customer: (id: string) => `/customers/${encodeURIComponent(id)}`,
  sale: (id: string) => withQuery("/reports/history", "sale", id),
  order: (id: string) => withQuery("/orders", "order", id),
  repair: (id: string) => `/repairs/${encodeURIComponent(id)}`,
  supplier: (id: string) => `/suppliers/${encodeURIComponent(id)}`,
  purchaseOrder: (supplierId: string, id: string) => withQuery(`/suppliers/${encodeURIComponent(supplierId)}`, "po", id),
  expense: (id: string) => withQuery("/expenses", "expense", id),
};

export function stockStatus(stock: number, minStock: number): "out_of_stock" | "low_stock" | "in_stock" {
  if (stock <= 0) return "out_of_stock";
  if (minStock > 0 && stock <= minStock) return "low_stock";
  return "in_stock";
}

export interface ProductRow {
  id: string;
  title: string;
  brand?: string | null;
  barcode?: string | null;
  price?: number | string | null;
  pos_price?: number | string | null;
  stock?: number | string | null;
  min_stock?: number | string | null;
  sale_unit?: string | null;
  image?: string | null;
}
export const PRODUCT_SEARCH_COLUMNS = "id,title,brand,barcode,price,pos_price,stock,min_stock,sale_unit,image";
export function productHit(r: ProductRow): SearchHit {
  const stock = num(r.stock);
  return {
    kind: "product",
    id: r.id,
    title: r.title,
    subtitle: join(r.brand, r.barcode, `${stock}${r.sale_unit && r.sale_unit !== "each" ? ` ${r.sale_unit}` : ""}`),
    ref: r.barcode || undefined,
    status: stockStatus(stock, num(r.min_stock)),
    amount: r.pos_price != null ? num(r.pos_price) : num(r.price),
    image: r.image || undefined,
    href: hrefs.product(r.id),
    actions: ["add_to_till"],
  };
}

export interface PackRow {
  id: string;
  name: string;
  description?: string | null;
  image?: string | null;
  status?: string | null;
  items?: unknown;
}
export const PACK_SEARCH_COLUMNS = "id,name,description,image,status,items";
export function packHit(r: PackRow, productNames: ReadonlyMap<string, string> = new Map()): SearchHit {
  const items = Array.isArray(r.items) ? (r.items as Array<{ product_id?: string; quantity?: number }>) : [];
  const names = items.map((i) => productNames.get(i.product_id ?? "")).filter(Boolean) as string[];
  const shown = names.slice(0, 3).join(", ");
  return {
    kind: "pack",
    id: r.id,
    title: r.name,
    subtitle: join(`${items.length}`, shown),
    status: r.status ?? undefined,
    image: r.image || undefined,
    href: hrefs.pack(r.id),
    actions: r.status === "active" ? ["add_to_till"] : [],
  };
}

export interface CustomerRow {
  id: string;
  name: string;
  phone?: string | null;
  phone_key?: string | null;
  email?: string | null;
  balance?: number | string | null;
}
export const CUSTOMER_SEARCH_COLUMNS = "id,name,phone,phone_key,balance";
export function customerHit(r: CustomerRow): SearchHit {
  const balance = num(r.balance);
  return {
    kind: "customer",
    id: r.id,
    title: r.name,
    subtitle: join(r.phone),
    ref: r.phone || undefined,
    status: balance > 0 ? "owing" : balance < 0 ? "in_credit" : undefined,
    amount: balance !== 0 ? balance : undefined,
    href: hrefs.customer(r.id),
    actions: ["record_payment"],
  };
}

export interface SaleRow {
  id: string;
  receipt_no: string;
  total_amount?: number | string | null;
  amount_paid?: number | string | null;
  payment_type?: string | null;
  sale_date?: string | null;
  customer_id?: string | null;
  cancelled_at?: string | null;
}
export const SALE_SEARCH_COLUMNS = "id,receipt_no,total_amount,amount_paid,payment_type,sale_date,customer_id,cancelled_at";
export function saleHit(r: SaleRow, customerName?: string | null): SearchHit {
  const total = num(r.total_amount);
  return {
    kind: "sale",
    id: r.id,
    title: `#${r.receipt_no}`,
    subtitle: join(day(r.sale_date), customerName, r.payment_type),
    ref: r.receipt_no,
    status: r.cancelled_at ? "cancelled" : num(r.amount_paid) + 0.005 >= total ? "paid" : "unpaid",
    amount: total,
    href: hrefs.sale(r.id),
    actions: ["reprint"],
  };
}

export interface OrderRow {
  id: string;
  status?: string | null;
  merchant_status?: string | null;
  total?: number | string | null;
  created_at?: string | null;
  customer_id?: string | null;
}
export const ORDER_SEARCH_COLUMNS = "id,status,merchant_status,total,created_at,customer_id";
export function orderStatusCode(r: Pick<OrderRow, "status" | "merchant_status">): string {
  if (r.merchant_status === "rejected") return "rejected";
  const waiting = !r.merchant_status || r.merchant_status === "pending";
  if (waiting && (!r.status || r.status === "processing" || r.status === "searching")) return "pending";
  return r.status ?? "pending";
}
export function orderHit(r: OrderRow, customerName?: string | null): SearchHit {
  const ref = orderRef(r.id);
  return {
    kind: "order",
    id: r.id,
    title: ref,
    subtitle: join(customerName, day(r.created_at)),
    ref,
    status: orderStatusCode(r),
    amount: num(r.total),
    href: hrefs.order(r.id),
    actions: [],
  };
}

export interface RepairRow {
  id: string;
  ticket_number: number;
  customer_name?: string | null;
  customer_phone?: string | null;
  device_model?: string | null;
  imei?: string | null;
  status?: string | null;
  estimated_cost?: number | string | null;
  final_cost?: number | string | null;
}
export const REPAIR_SEARCH_COLUMNS = "id,ticket_number,customer_name,customer_phone,device_model,imei,status,estimated_cost,final_cost";
export function repairHit(r: RepairRow): SearchHit {
  const cost = r.final_cost ?? r.estimated_cost;
  return {
    kind: "repair",
    id: r.id,
    title: join(r.device_model) || `#${r.ticket_number}`,
    subtitle: join(r.customer_name, r.customer_phone),
    ref: `#${r.ticket_number}`,
    status: r.status ?? undefined,
    amount: cost != null ? num(cost) : undefined,
    href: hrefs.repair(r.id),
    actions: [],
  };
}

export interface SupplierRow {
  id: string;
  name: string;
  contact_name?: string | null;
  phone?: string | null;
  email?: string | null;
  balance?: number | string | null;
  status?: string | null;
}
export const SUPPLIER_SEARCH_COLUMNS = "id,name,contact_name,email,phone,balance,status";
export function supplierHit(r: SupplierRow): SearchHit {
  const balance = num(r.balance);
  return {
    kind: "supplier",
    id: r.id,
    title: r.name,
    subtitle: join(r.contact_name, r.phone),
    ref: r.phone || undefined,
    status: r.status ?? undefined,
    amount: balance !== 0 ? balance : undefined,
    href: hrefs.supplier(r.id),
    actions: [],
  };
}

export interface PurchaseOrderRow {
  id: string;
  supplier_id: string;
  status?: string | null;
  total_cost?: number | string | null;
  order_date?: string | null;
}
export const PO_SEARCH_COLUMNS = "id,supplier_id,status,total_cost,order_date,notes";
/** Short reference of a purchase order: the first 8 hex chars of its id, upper-case. */
export const poRef = (id: string) => id.replace(/-/g, "").slice(0, 8).toUpperCase();
export function purchaseOrderHit(r: PurchaseOrderRow, supplierName?: string | null): SearchHit {
  const ref = poRef(r.id);
  return {
    kind: "purchase_order",
    id: r.id,
    title: join(supplierName) || `#${ref}`,
    subtitle: join(`#${ref}`, day(r.order_date)),
    ref,
    status: r.status ?? undefined,
    amount: num(r.total_cost),
    href: hrefs.purchaseOrder(r.supplier_id, r.id),
    actions: [],
  };
}

export interface ExpenseRow {
  id: string;
  description: string;
  amount?: number | string | null;
  expense_date?: string | null;
  person_name?: string | null;
  category?: { name?: string | null } | null;
}
export const EXPENSE_SEARCH_COLUMNS = "id,description,amount,expense_date,person_name,category:pos_expense_categories(id,name)";
export function expenseHit(r: ExpenseRow): SearchHit {
  return {
    kind: "expense",
    id: r.id,
    title: r.description,
    subtitle: join(r.category?.name, r.person_name, day(r.expense_date)),
    amount: num(r.amount),
    href: hrefs.expense(r.id),
    actions: [],
  };
}

/** Marks hits found by the typo-tolerant pass. */
export const asFuzzy = (h: SearchHit): SearchHit => ({ ...h, fuzzy: true });

/** Merge ilike and fuzzy hits: ilike first, no duplicate ids, capped. */
export function mergeHits(primary: SearchHit[], fuzzy: SearchHit[], cap: number): SearchHit[] {
  const seen = new Set(primary.map((h) => h.id));
  return [...primary, ...fuzzy.filter((h) => !seen.has(h.id))].slice(0, cap);
}

// ─── Roles ───────────────────────────────────────────────────────────

export type SearchRole = "owner" | "manager" | "cashier" | "repair";

/** Kinds a till role may search (the owner is `owner`): mirrors the gates of the pages' endpoints. */
export const KIND_ROLES: Record<SearchKind, readonly SearchRole[]> = {
  product: ["owner", "manager", "cashier", "repair"],
  pack: ["owner", "manager"],
  customer: ["owner", "manager", "cashier", "repair"],
  sale: ["owner", "manager", "cashier"],
  order: ["owner", "manager", "cashier", "repair"],
  repair: ["owner", "manager", "repair"],
  supplier: ["owner", "manager", "cashier", "repair"],
  purchase_order: ["owner", "manager"],
  expense: ["owner", "manager", "repair"],
};
/**
 * The same gates by permission (lib/pos-permissions.ts): with no overrides every role gets exactly the kinds KIND_ROLES lists
 * (pos-search.test.ts proves it); an owner override of the key decides otherwise. `any` = every staff member.
 */
export const KIND_GATES: Record<SearchKind, "any" | { key: PermissionKey; base?: readonly PosStaffRole[] }> = {
  product: { key: "products_view" },
  pack: { key: "products_manage" },
  customer: { key: "customers" },
  sale: { key: "till_sell" },
  order: "any",
  repair: { key: "repairs" },
  supplier: { key: "purchases" },
  purchase_order: { key: "purchases", base: ["manager"] },
  expense: { key: "expenses" },
};
export function kindAllowedFor(staff: PermStaff | null, kind: SearchKind): boolean {
  if (staff === null) return true;
  const g = KIND_GATES[kind];
  return g === "any" ? true : keyAllowed(staff, { kind: "key", key: g.key, ...(g.base ? { base: g.base } : {}) });
}
export const kindsForStaff = (staff: PermStaff | null): SearchKind[] => SEARCH_KINDS.filter((k) => kindAllowedFor(staff, k));
export const kindsForRole = (role: SearchRole): SearchKind[] => SEARCH_KINDS.filter((k) => KIND_ROLES[k].includes(role));
/** Cashiers (and repair staff) never see cost or margin. */
export const roleSeesCost = (role: SearchRole) => role === "owner" || role === "manager";

/** Parse the `kinds` CSV: unknown entries are ignored; null when absent/blank. */
export function parseKinds(csv: string | undefined | null): SearchKind[] | null {
  if (!csv?.trim()) return null;
  return csv.split(",").map((s) => s.trim()).filter(isSearchKind);
}

/** Kinds to search: role-allowed ∩ prefix filter ∩ `kinds` param. */
export function resolveKinds(who: SearchRole | PermStaff | null, filter: readonly SearchKind[] | null, requested: readonly SearchKind[] | null): SearchKind[] {
  const allowed = typeof who === "string" ? kindsForRole(who) : kindsForStaff(who);
  return allowed.filter((k) => (!filter || filter.includes(k)) && (!requested || requested.includes(k)));
}

/** Which kinds an intent makes worth querying (a phone number never matches an expense). */
export function kindsForIntent(intent: SearchIntent): readonly SearchKind[] | null {
  if (intent.type === "phone") return ["product", "customer", "order", "repair", "supplier"];
  if (intent.type === "ref") return ["sale", "order", "repair", "purchase_order"];
  return null;
}

/** Text shorter than this finds nothing unless an intent (barcode / phone / ref) matched. */
export const isTooShort = (intent: SearchIntent) =>
  intent.type === "text" && intent.text.length < MIN_TEXT_LENGTH;
