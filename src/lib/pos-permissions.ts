// Blink POS per-staff permissions (pure; node-tested in pos-permissions.test.ts).
//
// A staff member keeps a base role (manager | cashier | repair). `pos_staff.permissions` holds per-staff overrides
// { key: boolean } on top of that role's ROLE_DEFAULTS; null / a missing key = the role default, so a staff member with
// no overrides behaves exactly as when every route was gated by a fixed role list.
//
// ROLE_DEFAULTS is derived from the gates the routes had BEFORE this module existed (every `requirePosRole(...)` list), and
// the equivalence test in pos-permissions.test.ts proves that, with `permissions = null`, every mapped operation answers
// exactly as the old role list did. Where the old gates disagree with the shared spec's table the code won (see the notes
// on `purchases`, `debts`, `reports`, `sales_history`).
//
// The server is the security boundary: `requirePosRole` (middleware/pos-auth.ts) asks `decide()` for every staff request.
// The owner (no staff unlocked) always passes; "owner only" means no staff member ever does.
import type { PosStaffRole } from "./pos-auth";

// ─── Keys ───────────────────────────────────────────────────────────────────────────────────────────────────────────

export const PERMISSION_KEYS = [
  "till_sell",
  "till_discount",
  "sale_cancel",
  "sale_return",
  "sales_history",
  "products_view",
  "products_manage",
  "stock_adjust",
  "see_costs",
  "purchases",
  "customers",
  "debts",
  "expenses",
  "cash_drawer",
  "cash_history",
  "reports",
  "online_orders",
  "online_manage",
  "staff_manage",
  "settings",
  "repairs",
  "flexy",
] as const;
export type PermissionKey = (typeof PERMISSION_KEYS)[number];
/** The stored overrides. A key that is absent means "the role default". */
export type Permissions = Partial<Record<PermissionKey, boolean>>;
export const isPermissionKey = (k: string): k is PermissionKey => (PERMISSION_KEYS as readonly string[]).includes(k);

export const STAFF_TITLE_MAX = 40;

// ─── Defaults (what each base role may do with no overrides) ────────────────────────────────────────────────────────

const ROLES: readonly PosStaffRole[] = ["manager", "cashier", "repair"];
/** Which roles hold each key by default. Manager = every key. */
const DEFAULT_HOLDERS: Record<PermissionKey, readonly PosStaffRole[]> = {
  till_sell: ["manager", "cashier"],
  // A cashier edits prices only when the store setting `till_price_edit` = "everyone": that is decided by the till and by
  // `till_price_edit` itself (the server does not check it today); the explicit override, when set, wins over the setting.
  till_discount: ["manager"],
  sale_cancel: ["manager"],
  sale_return: ["manager"],
  // GET /pos/reports/sales: manager + repair. (A cashier's own receipts are part of `till_sell`.)
  sales_history: ["manager", "repair"],
  products_view: ["manager", "cashier", "repair"],
  products_manage: ["manager"],
  stock_adjust: ["manager"],
  see_costs: ["manager"],
  // Today every suppliers / purchase-order route is open to all three roles (suppliers/shared.ts `gate`): code wins.
  purchases: ["manager", "cashier", "repair"],
  customers: ["manager", "cashier", "repair"],
  // Today the debts list / payments / reminders are open to all three roles: code wins.
  debts: ["manager", "cashier", "repair"],
  expenses: ["manager", "repair"],
  cash_drawer: ["manager", "cashier"],
  cash_history: ["manager"],
  // Today stats / AI reports / saved reports are manager + repair: code wins.
  reports: ["manager", "repair"],
  online_orders: ["manager", "cashier"],
  online_manage: ["manager"],
  staff_manage: ["manager"],
  settings: ["manager"],
  repairs: ["manager", "repair"],
  flexy: ["manager", "cashier"],
};
export const ROLE_DEFAULTS: Record<PosStaffRole, Record<PermissionKey, boolean>> = Object.fromEntries(
  ROLES.map((r) => [r, Object.fromEntries(PERMISSION_KEYS.map((k) => [k, DEFAULT_HOLDERS[k].includes(r)]))])
) as Record<PosStaffRole, Record<PermissionKey, boolean>>;

// ─── Effective permission ───────────────────────────────────────────────────────────────────────────────────────────

/** A staff member as the permission code needs it. `null` (a staff slot with nobody) = the owner. */
export interface PermStaff {
  role: PosStaffRole;
  permissions?: Permissions | null;
}

/** The explicit override of `key`, or undefined when the role default applies. */
export function override(staff: PermStaff, key: PermissionKey): boolean | undefined {
  const v = staff.permissions?.[key];
  return typeof v === "boolean" ? v : undefined;
}

/** `permissions?.[key] ?? ROLE_DEFAULTS[role][key]`; the owner (null) has every permission, always. */
export function effective(staff: PermStaff | null, key: PermissionKey): boolean {
  if (staff === null) return true;
  return override(staff, key) ?? ROLE_DEFAULTS[staff.role]?.[key] ?? false;
}

/** The keys `staff` effectively holds. */
export const effectiveSet = (staff: PermStaff | null): PermissionKey[] => PERMISSION_KEYS.filter((k) => effective(staff, k));

/**
 * What a staff member would hold with this base role and these overrides (used to compare a staff member being created
 * or edited with the person doing it).
 */
export const effectiveOf = (role: PosStaffRole, permissions: Permissions | null | undefined): PermissionKey[] => effectiveSet({ role, permissions });

/** The first key `target` holds that `actor` does not (null = `actor` holds all of them). The owner (actor null) holds all. */
export function firstMissing(actor: PermStaff | null, target: PermissionKey[]): PermissionKey | null {
  if (actor === null) return null;
  return target.find((k) => !effective(actor, k)) ?? null;
}

// ─── Validation ─────────────────────────────────────────────────────────────────────────────────────────────────────

export type ParsedPermissions = { ok: true; value: Permissions | null } | { ok: false; code: "invalid_permission"; error: string };

/** null / undefined -> reset to the role defaults. An object of known keys -> booleans. Anything else is refused. */
export function parsePermissions(input: unknown): ParsedPermissions {
  if (input === null || input === undefined) return { ok: true, value: null };
  if (typeof input !== "object" || Array.isArray(input)) return { ok: false, code: "invalid_permission", error: "permissions must be an object of permission keys to true / false." };
  const out: Permissions = {};
  for (const [k, v] of Object.entries(input as Record<string, unknown>)) {
    if (!isPermissionKey(k)) return { ok: false, code: "invalid_permission", error: `Unknown permission: ${k.slice(0, 40)}` };
    if (typeof v !== "boolean") return { ok: false, code: "invalid_permission", error: `Permission ${k} must be true or false.` };
    out[k] = v;
  }
  return { ok: true, value: out };
}

/** Reads the stored column defensively (anything that is not an object of known boolean keys is dropped, never trusted). */
export function storedPermissions(raw: unknown): Permissions | null {
  if (raw === null || raw === undefined || typeof raw !== "object" || Array.isArray(raw)) return null;
  const out: Permissions = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) if (isPermissionKey(k) && typeof v === "boolean") out[k] = v;
  return out;
}

/** Postgres "undefined_column": the migration adding `permissions` / `title` has not been applied yet. */
export const isMissingColumn = (err: { code?: string | null; message?: string | null } | null | undefined): boolean =>
  !!err && (err.code === "42703" || /column .*(permissions|title).* does not exist/i.test(err.message ?? ""));

export const cleanTitle = (t: unknown): string | null => (typeof t === "string" && t.trim() ? t.trim().slice(0, STAFF_TITLE_MAX) : null);

// ─── Route classes (method + path -> what gates it) ─────────────────────────────────────────────────────────────────

/**
 * - key        allowed iff the staff member effectively holds `key` (`base`: the roles that pass WITHOUT an explicit
 *              override, for the few routes whose old role list differs from the key's default; an explicit override wins)
 * - owner_only staff never (switch store, Blink Cash / earnings / flexy wallet, backup)
 * - any_staff  every unlocked staff member (lock / unlock, me, nav, sync, search, till settings read)
 * - public     no POS bearer at all (sign-in, onboarding, the phone page of an invoice scan)
 */
export type RouteClass =
  | { kind: "key"; key: PermissionKey; base?: readonly PosStaffRole[] }
  | { kind: "owner_only" }
  | { kind: "any_staff" }
  | { kind: "public" };

const K = (key: PermissionKey, base?: readonly PosStaffRole[]): RouteClass => ({ kind: "key", key, ...(base ? { base } : {}) });
const OWNER: RouteClass = { kind: "owner_only" };
const ANY: RouteClass = { kind: "any_staff" };
const PUBLIC: RouteClass = { kind: "public" };
const M: readonly PosStaffRole[] = ["manager"];
const MR: readonly PosStaffRole[] = ["manager", "repair"];
const ALL: readonly PosStaffRole[] = ["manager", "cashier", "repair"];

type Entry = { methods: string[]; pattern: string; cls: RouteClass };
const r = (methods: string, pattern: string, cls: RouteClass): Entry => ({ methods: methods.split(" "), pattern, cls });

/** EVERY `/pos/*` operation. A new route without an entry fails the openapi walk in pos-permissions.test.ts. */
export const POS_ROUTES: Entry[] = [
  // auth (sign-in, onboarding: no POS bearer; the rest answer to the session itself)
  r("POST", "/pos/auth/send-otp", PUBLIC),
  r("POST", "/pos/auth/verify-otp", PUBLIC),
  r("POST", "/pos/auth/select-store", PUBLIC),
  r("POST", "/pos/auth/oauth", PUBLIC),
  r("GET", "/pos/auth/onboarding", PUBLIC),
  r("POST", "/pos/auth/onboarding/account", PUBLIC),
  r("POST", "/pos/auth/onboarding/uploads", PUBLIC),
  r("POST", "/pos/auth/onboarding/stores", PUBLIC),
  r("POST", "/pos/auth/handoff", PUBLIC),
  r("POST", "/pos/auth/refresh", PUBLIC),
  r("POST", "/pos/auth/logout", ANY),
  r("POST", "/pos/auth/switch-store", OWNER),
  r("GET", "/pos/me", ANY),
  r("GET", "/pos/nav", ANY),
  // staff
  r("GET", "/pos/staff/pick", ANY),
  r("POST", "/pos/staff/unlock", ANY),
  r("POST", "/pos/staff/lock", ANY),
  r("POST", "/pos/staff/lock-screen", ANY),
  r("PUT", "/pos/staff/owner-pin", OWNER),
  r("GET POST", "/pos/staff", K("staff_manage")),
  r("PATCH DELETE", "/pos/staff/:id", K("staff_manage")),
  // cash drawer
  r("POST", "/pos/cash/sessions", K("cash_drawer")),
  r("POST", "/pos/cash/sessions/:id/close", K("cash_drawer")),
  r("GET", "/pos/cash/sessions/current", K("cash_drawer")),
  r("POST", "/pos/cash/movements", K("cash_drawer")),
  r("GET", "/pos/cash/sessions", K("cash_history")),
  r("GET", "/pos/cash/sessions/:id", K("cash_history")),
  // catalog
  r("GET", "/pos/catalog/products", K("products_view")),
  r("GET", "/pos/catalog/products/low-stock", K("products_view")),
  r("GET", "/pos/catalog/products/expiring", K("products_view")),
  r("GET", "/pos/catalog/products/barcode/:code", K("products_view")),
  r("GET", "/pos/catalog/products/:id", K("products_view")),
  r("GET", "/pos/catalog/categories", K("products_view")),
  r("GET", "/pos/catalog/products/export", K("products_manage")),
  r("POST", "/pos/catalog/products", K("products_manage")),
  r("PATCH DELETE", "/pos/catalog/products/:id", K("products_manage")),
  r("POST", "/pos/catalog/products/delete-many", K("products_manage")),
  r("POST", "/pos/catalog/products/import", K("products_manage")),
  r("POST", "/pos/catalog/categories", K("products_manage")),
  r("POST", "/pos/catalog/categories/delete", K("products_manage")),
  r("POST", "/pos/catalog/categories/import", K("products_manage")),
  r("GET", "/pos/catalog/library", K("products_manage")),
  r("POST", "/pos/catalog/library/:id/add", K("products_manage")),
  r("POST", "/pos/catalog/image-from-url", K("products_manage")),
  r("GET", "/pos/catalog/products/:id/stock", K("stock_adjust")),
  r("POST", "/pos/catalog/products/:id/stock/adjust", K("stock_adjust")),
  r("PATCH", "/pos/catalog/stock/batches/:id", K("stock_adjust")),
  // sales
  r("POST GET", "/pos/sales", K("till_sell")),
  r("GET", "/pos/sales/packs", K("till_sell")),
  r("GET", "/pos/sales/:id", K("till_sell")),
  r("POST", "/pos/sales/:id/returns", K("sale_return")),
  r("POST", "/pos/sales/:id/cancel", K("sale_cancel")),
  // legal sales invoices (created by the invoice.create sync op, which is gated by till_sell)
  r("GET", "/pos/invoices", K("till_sell")),
  // customers and debts (write-off / voiding a payment were manager + repair, which is `expenses`' default set)
  r("GET", "/pos/customers/debts", K("debts")),
  r("POST", "/pos/customers/:id/payments", K("debts")),
  r("POST", "/pos/customers/:id/remind", K("debts")),
  r("POST", "/pos/customers/:id/remind-sms", K("debts")),
  r("POST", "/pos/customers/:id/write-off", K("expenses")),
  r("POST", "/pos/customers/payments/:id/void", K("expenses")),
  r("GET POST", "/pos/customers", K("customers")),
  r("GET PATCH DELETE", "/pos/customers/:id", K("customers")),
  r("GET", "/pos/customers/:id/statement", K("customers")),
  // suppliers and purchases (all three roles today)
  r("GET", "/pos/suppliers/product-options", K("purchases")),
  r("GET", "/pos/suppliers/price-history/:product_id", K("purchases")),
  r("GET", "/pos/suppliers/purchase-lookup/:code", K("purchases")),
  r("GET", "/pos/suppliers/purchase-products", K("purchases")),
  r("GET", "/pos/suppliers/:id/usual-products", K("purchases")),
  r("POST", "/pos/suppliers/purchase-orders", K("purchases")),
  r("GET PATCH DELETE", "/pos/suppliers/purchase-orders/:id", K("purchases")),
  r("POST", "/pos/suppliers/purchase-orders/:id/receive", K("purchases")),
  r("GET POST", "/pos/suppliers/direct-purchases", K("purchases")),
  r("DELETE", "/pos/suppliers/direct-purchases/:id", K("purchases")),
  r("POST", "/pos/suppliers/:id/payments", K("purchases")),
  r("PATCH DELETE", "/pos/suppliers/payments/:id", K("purchases")),
  r("POST", "/pos/suppliers/:id/credits", K("purchases")),
  r("PATCH DELETE", "/pos/suppliers/credits/:id", K("purchases")),
  r("GET POST", "/pos/suppliers", K("purchases")),
  r("GET PATCH DELETE", "/pos/suppliers/:id", K("purchases")),
  // invoice scans (manager only today)
  r("POST", "/pos/invoice-scans/links", K("purchases", M)),
  r("GET", "/pos/invoice-scans/links/:token", K("purchases", M)),
  r("GET POST", "/pos/invoice-scans/phone/:token", PUBLIC),
  r("POST", "/pos/invoice-scans", K("purchases", M)),
  r("GET", "/pos/invoice-scans/:id", K("purchases", M)),
  r("POST", "/pos/invoice-scans/:id/discard", K("purchases", M)),
  r("POST", "/pos/invoice-scans/:id/save", K("purchases", M)),
  // repairs
  r("GET POST", "/pos/repairs/purchases", K("repairs")),
  r("POST", "/pos/repairs/purchases/items/:itemId/assign", K("repairs")),
  r("DELETE", "/pos/repairs/purchases/:id", K("repairs")),
  r("GET", "/pos/repairs/purchases/:id/receipt-image", K("repairs")),
  r("POST", "/pos/repairs/purchases/scan", K("repairs")),
  r("GET", "/pos/repairs/stats", K("repairs")),
  r("GET", "/pos/repairs/options", K("repairs")),
  r("GET POST", "/pos/repairs", K("repairs")),
  r("GET PATCH DELETE", "/pos/repairs/:id", K("repairs")),
  r("POST", "/pos/repairs/:id/status", K("repairs")),
  r("POST", "/pos/repairs/:id/events", K("repairs")),
  r("POST", "/pos/repairs/:id/notified", K("repairs")),
  r("POST", "/pos/repairs/:id/parts", K("repairs")),
  r("DELETE", "/pos/repairs/parts/:partId", K("repairs")),
  r("POST", "/pos/repairs/:id/payments", K("repairs")),
  r("POST", "/pos/repairs/:id/collect", K("repairs")),
  r("POST", "/pos/repairs/:id/warranty", K("repairs")),
  // finance
  r("GET POST", "/pos/finance/expense-categories", K("expenses")),
  r("PATCH DELETE", "/pos/finance/expense-categories/:id", K("expenses")),
  r("GET POST", "/pos/finance/income-categories", K("expenses")),
  r("PATCH DELETE", "/pos/finance/income-categories/:id", K("expenses")),
  r("GET POST", "/pos/finance/expenses", K("expenses")),
  r("PATCH", "/pos/finance/expenses/:id", K("expenses")),
  r("DELETE", "/pos/finance/expenses/:id", K("expenses", M)),
  r("GET POST", "/pos/finance/income", K("expenses")),
  r("PATCH DELETE", "/pos/finance/income/:id", K("expenses")),
  r("GET", "/pos/finance/people", K("expenses")),
  // flexy (the wallet is Blink Cash money: owner only)
  r("GET", "/pos/flexy/wallet/topup-options", OWNER),
  r("GET", "/pos/flexy/wallet/topup-quote", OWNER),
  r("POST", "/pos/flexy/wallet/topups", OWNER),
  r("GET", "/pos/flexy/wallet/topups/:payment_id", OWNER),
  r("GET", "/pos/flexy/wallet/entries", OWNER),
  r("GET", "/pos/flexy/balance", K("flexy")),
  r("GET", "/pos/flexy/catalog", K("flexy")),
  r("POST", "/pos/flexy/topups", K("flexy")),
  r("POST", "/pos/flexy/vouchers", K("flexy")),
  r("GET", "/pos/flexy/orders", K("flexy")),
  r("GET", "/pos/flexy/orders/:id", K("flexy")),
  r("POST", "/pos/flexy/orders/:id/refresh", K("flexy", M)),
  r("POST", "/pos/flexy/orders/:id/reveal", K("flexy", M)),
  // reports (stats / AI / saved reports were manager + repair; the day summary every role; zakat manager only)
  r("GET", "/pos/reports/stats", K("reports")),
  r("GET", "/pos/reports/today", K("reports", ALL)),
  r("GET", "/pos/reports/sales", K("sales_history")),
  r("POST", "/pos/reports/ai", K("reports")),
  r("GET POST", "/pos/reports/history", K("reports")),
  r("DELETE", "/pos/reports/history/:id", K("reports")),
  r("GET", "/pos/zakat", K("reports", M)),
  r("PUT", "/pos/zakat/settings", K("reports", M)),
  r("POST", "/pos/zakat/assessments", K("reports", M)),
  r("DELETE", "/pos/zakat/assessments/:id", K("reports", M)),
  r("POST", "/pos/zakat/payments", K("reports", M)),
  r("DELETE", "/pos/zakat/payments/:id", K("reports", M)),
  // settings
  r("GET", "/pos/settings", ANY),
  r("PUT", "/pos/settings", K("settings", MR)),
  r("GET", "/pos/settings/offline", ANY),
  r("PUT", "/pos/settings/offline", K("settings")),
  // online orders badge, search, backup
  r("GET", "/pos/orders/count", ANY),
  r("GET", "/pos/search/peek", ANY),
  r("GET", "/pos/search", ANY),
  r("GET", "/pos/backup/summary", OWNER),
  r("GET", "/pos/backup", OWNER),
  r("POST", "/pos/backup/restore/preview", OWNER),
  r("POST", "/pos/backup/restore", OWNER),
  // sync (the till's background channel: any unlocked staff; the review / device admin is `settings`)
  r("POST", "/pos/usage", ANY),
  r("POST", "/pos/sync/heartbeat", ANY),
  r("POST", "/pos/sync/push", ANY),
  r("GET", "/pos/sync/pull", ANY),
  r("POST", "/pos/sync/rescue", K("settings")),
  r("GET", "/pos/sync/devices", K("settings")),
  r("PATCH", "/pos/sync/devices/:id", K("settings")),
  r("GET", "/pos/sync/issues", K("settings")),
  r("POST", "/pos/sync/issues/:id/resolve", K("settings")),
  r("POST", "/pos/sync/issues/:id/keep-mine", K("settings")),
];

const compile = (pattern: string) => new RegExp(`^${pattern.split("/").map((s) => (s.startsWith(":") ? "[^/]+" : s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))).join("/")}$`);
/** Literal segments sort before `:param` ones, so `/products/export` is tried before `/products/:id`. */
const specificity = (pattern: string) => pattern.split("/").map((s) => (s.startsWith(":") ? "1" : "0")).join("");

const COMPILED = POS_ROUTES.flatMap((e) => e.methods.map((m) => ({ method: m, pattern: e.pattern, re: compile(e.pattern), cls: e.cls, spec: specificity(e.pattern) }))).sort((a, b) =>
  a.spec < b.spec ? -1 : a.spec > b.spec ? 1 : 0
);

/** `path` without the deploy's BASE_PATH (a whole segment only) and without a trailing slash. */
export function relativePath(path: string, basePath = ""): string {
  const p = basePath && (path === basePath || path.startsWith(`${basePath}/`)) ? path.slice(basePath.length) || "/" : path;
  return p.length > 1 ? p.replace(/\/+$/, "") : p;
}

/** What gates this request, or null when no entry matches (the caller then falls back to the route's own role list). */
export function classifyPosRoute(method: string, path: string, basePath = ""): RouteClass | null {
  const p = relativePath(path, basePath);
  const m = method.toUpperCase();
  return COMPILED.find((e) => e.method === m && e.re.test(p))?.cls ?? null;
}

/** An openapi path (`/pos/sales/{id}/cancel`) as a concrete request path. */
export const concretePath = (openapiPath: string) => openapiPath.replace(/\{[^}]+\}/g, "x");

// ─── Decisions ──────────────────────────────────────────────────────────────────────────────────────────────────────

export type Decision = { allowed: true } | { allowed: false; permission?: PermissionKey };

/** The key rule: an explicit override wins; otherwise the route's own `base` roles, otherwise the key's role default. */
export function keyAllowed(staff: PermStaff, cls: Extract<RouteClass, { kind: "key" }>): boolean {
  const o = override(staff, cls.key);
  if (o !== undefined) return o;
  return cls.base ? cls.base.includes(staff.role) : ROLE_DEFAULTS[staff.role]?.[cls.key] === true;
}

/**
 * Whether `staff` may pass a `requirePosRole(...roles)` gate on a request of `class`.
 *  - the owner (null) always passes; a gate that lists NO role is owner only (fails closed whatever the map says)
 *  - an unmapped request (cls null) keeps today's role-list check
 */
export function decide(staff: PermStaff | null, roles: readonly PosStaffRole[], cls: RouteClass | null): Decision {
  if (staff === null) return { allowed: true };
  if (roles.length === 0) return { allowed: false };
  if (cls === null) return roles.includes(staff.role) ? { allowed: true } : { allowed: false };
  switch (cls.kind) {
    case "any_staff":
    case "public":
      return { allowed: true };
    case "owner_only":
      return { allowed: false };
    case "key":
      return keyAllowed(staff, cls) ? { allowed: true } : { allowed: false, permission: cls.key };
  }
}

/** Convenience for the middleware: classify the request and decide. */
export function decideRequest(staff: PermStaff | null, roles: readonly PosStaffRole[], method: string, path: string, basePath = ""): Decision {
  return decide(staff, roles, classifyPosRoute(method, path, basePath));
}

// ─── Merchant endpoints reachable with a POS token (middleware/auth.ts) ─────────────────────────────────────────────

export type PosMerchantAccessKind = "orders" | "manage" | "account";
/** The class of each access kind: orders <-> online_orders, manage <-> online_manage, account = owner only. */
export const MERCHANT_ACCESS_CLASS: Record<PosMerchantAccessKind, RouteClass> = {
  orders: K("online_orders"),
  manage: K("online_manage"),
  account: OWNER,
};

/** Same decision as before for a POS token on a merchant endpoint, from the staff member's permissions. */
export function merchantAccessAllowed(staff: PermStaff | null, access: PosMerchantAccessKind): Decision {
  if (staff === null) return { allowed: true };
  const cls = MERCHANT_ACCESS_CLASS[access];
  if (cls.kind !== "key") return { allowed: false };
  return keyAllowed(staff, cls) ? { allowed: true } : { allowed: false, permission: cls.key };
}

// ─── Data that follows a permission ─────────────────────────────────────────────────────────────────────────────────

/** Buying prices, margins, stock value: owner, or a staff member holding `see_costs`. */
export const canSeeCosts = (staff: PermStaff | null): boolean => effective(staff, "see_costs");

/**
 * Today's profit on the till's day summary. Before permissions only a cashier was denied it (repair staff saw it, though
 * not the product costs), so without an explicit `see_costs` override that rule stays; an explicit override decides.
 */
export function canSeeDayProfit(staff: PermStaff | null): boolean {
  if (staff === null) return true;
  return override(staff, "see_costs") ?? staff.role !== "cashier";
}

// ─── Staff administration guards ────────────────────────────────────────────────────────────────────────────────────

export type StaffWriteVerdict = { ok: true } | { ok: false; code: "owner_only" } | { ok: false; code: "pos_role_denied"; permission: PermissionKey };

/**
 * Who may write what on pos_staff. `title` and `permissions` are the OWNER's alone (any non-owner that sends either field,
 * even null, gets owner_only). A non-owner (a manager, or any staff holding `staff_manage`) may only create / edit / delete a
 * staff member whose effective permissions, before AND after the change, they hold themselves: nobody can lift anyone (or
 * themselves) above what they hold. A manager with no overrides holds every key, so today's manager flow is unchanged.
 */
export function checkStaffWrite(
  actor: PermStaff | null,
  change: { sendsOwnerFields: boolean; before?: { role: PosStaffRole; permissions?: Permissions | null } | null; after?: { role: PosStaffRole; permissions?: Permissions | null } | null }
): StaffWriteVerdict {
  if (actor === null) return { ok: true };
  if (change.sendsOwnerFields) return { ok: false, code: "owner_only" };
  for (const side of [change.before, change.after]) {
    if (!side) continue;
    const missing = firstMissing(actor, effectiveOf(side.role, side.permissions));
    if (missing) return { ok: false, code: "pos_role_denied", permission: missing };
  }
  return { ok: true };
}

/** Whether a staff member of this role (with these overrides) may record sales. */
export const canSellAs = (role: PosStaffRole, permissions?: Permissions | null): boolean => effective({ role, permissions }, "till_sell");

/** Whether `staff` may take part in the offline `kind` of op (same keys as the online routes). */
export const can = (staff: PermStaff | null, key: PermissionKey): boolean => effective(staff, key);
