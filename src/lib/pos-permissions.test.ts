import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { Hono } from "hono";
import { posMerchantAccess, type PosStaffRole } from "./pos-auth";
import {
  canSeeCosts,
  canSeeDayProfit,
  checkStaffWrite,
  classifyPosRoute,
  concretePath,
  decide,
  decideRequest,
  effective,
  effectiveOf,
  isMissingColumn,
  keyAllowed,
  merchantAccessAllowed,
  MERCHANT_ACCESS_CLASS,
  parsePermissions,
  PERMISSION_KEYS,
  ROLE_DEFAULTS,
  type Permissions,
} from "./pos-permissions";
import { canDo } from "./pos-sync-money";
import { canWriteCatalog } from "./pos-sync-catalog";
import { kindsForRole, kindsForStaff, SEARCH_KINDS } from "./pos-search";
import { costAccess } from "./pos-sync-catalog-pull";
import { authorMay, API_CALL_ALLOWLIST } from "./pos-sync-api-call";
import { requirePosRole } from "../middleware/pos-auth";

const ROLES: PosStaffRole[] = ["manager", "cashier", "repair"];
const openapi = JSON.parse(readFileSync(new URL("../../openapi.json", import.meta.url), "utf8")) as { paths: Record<string, Record<string, unknown>> };
const baseline = JSON.parse(readFileSync(new URL("./pos-permissions.baseline.json", import.meta.url), "utf8")) as { method: string; path: string; roles: string[] | null }[];
const HTTP = ["get", "post", "put", "patch", "delete"];

describe("keys and defaults", () => {
  it("has the 22 keys and the manager holds every one", () => {
    assert.equal(PERMISSION_KEYS.length, 22);
    for (const k of PERMISSION_KEYS) assert.equal(ROLE_DEFAULTS.manager[k], true, k);
  });
  it("the owner (null) holds everything; overrides win over the role default", () => {
    for (const k of PERMISSION_KEYS) assert.equal(effective(null, k), true);
    assert.equal(effective({ role: "cashier" }, "sale_cancel"), false);
    assert.equal(effective({ role: "cashier", permissions: { sale_cancel: true } }, "sale_cancel"), true);
    assert.equal(effective({ role: "manager", permissions: { reports: false } }, "reports"), false);
    assert.equal(effective({ role: "cashier", permissions: {} }, "till_sell"), true);
  });
});

describe("parsePermissions", () => {
  it("accepts null, {} and known boolean keys", () => {
    assert.deepEqual(parsePermissions(null), { ok: true, value: null });
    assert.deepEqual(parsePermissions({ till_sell: false }), { ok: true, value: { till_sell: false } });
  });
  it("refuses unknown keys, non-booleans and non-objects with invalid_permission", () => {
    for (const bad of [{ nope: true }, { till_sell: "yes" }, [], "x", 3, { __proto__x: true }]) {
      const r = parsePermissions(bad);
      assert.equal(r.ok, false);
      if (!r.ok) assert.equal(r.code, "invalid_permission");
    }
  });
  it("detects a missing column", () => {
    assert.equal(isMissingColumn({ code: "42703" }), true);
    assert.equal(isMissingColumn({ message: "column pos_staff.permissions does not exist" }), true);
    assert.equal(isMissingColumn({ code: "23505", message: "dup" }), false);
    assert.equal(isMissingColumn(null), false);
  });
});

describe("route map covers the whole API", () => {
  const ops: { method: string; path: string }[] = [];
  for (const [p, item] of Object.entries(openapi.paths)) for (const m of Object.keys(item)) if (HTTP.includes(m)) ops.push({ method: m.toUpperCase(), path: p });

  it("every /pos/* operation in openapi.json is mapped", () => {
    const missing = ops.filter((o) => o.path.startsWith("/pos/") && !classifyPosRoute(o.method, concretePath(o.path))).map((o) => `${o.method} ${o.path}`);
    assert.deepEqual(missing, [], `unmapped POS routes (add them to POS_ROUTES): ${missing.join(", ")}`);
  });
  it("the map has no entry for a route that does not exist", () => {
    const real = new Set(ops.map((o) => `${o.method} ${o.path.replace(/\{[^}]+\}/g, ":p")}`));
    const bogus = baseline.filter((b) => !real.has(`${b.method} ${b.path.replace(/:[A-Za-z_]+/g, ":p")}`));
    assert.deepEqual(bogus, []);
  });
  it("every merchant operation a POS token may reach is mapped to online_orders / online_manage / owner", () => {
    for (const o of ops.filter((x) => !x.path.startsWith("/pos/"))) {
      const access = posMerchantAccess(o.method, concretePath(o.path));
      if (access) assert.ok(MERCHANT_ACCESS_CLASS[access], `${o.method} ${o.path}`);
    }
    assert.deepEqual(MERCHANT_ACCESS_CLASS.orders, { kind: "key", key: "online_orders" });
    assert.deepEqual(MERCHANT_ACCESS_CLASS.manage, { kind: "key", key: "online_manage" });
    assert.deepEqual(MERCHANT_ACCESS_CLASS.account, { kind: "owner_only" });
  });
  it("specific paths win over :id ones; unknown paths are unmapped", () => {
    assert.deepEqual(classifyPosRoute("GET", "/pos/catalog/products/export"), { kind: "key", key: "products_manage" });
    assert.deepEqual(classifyPosRoute("GET", "/pos/catalog/products/abc"), { kind: "key", key: "products_view" });
    assert.deepEqual(classifyPosRoute("GET", "/blink/pos/cash/sessions/current", "/blink"), { kind: "key", key: "cash_drawer" });
    assert.equal(classifyPosRoute("GET", "/pos/brand-new/thing"), null);
    assert.equal(classifyPosRoute("DELETE", "/pos/catalog/products/export/x"), null);
  });
});

describe("null permissions = exactly today's decision, for every gate", () => {
  const ALL = ROLES;
  for (const role of ALL) {
    it(`role ${role}: new decision equals the old role-list decision on all ${baseline.length} operations`, () => {
      const diffs: string[] = [];
      for (const b of baseline) {
        const old = b.roles === null ? true : b.roles.includes(role); // no gate = any staff
        const gate = (b.roles ?? ALL) as PosStaffRole[]; // the gate the route has now (the catalog reads got an all-roles gate)
        const cls = classifyPosRoute(b.method, concretePath(b.path));
        for (const permissions of [null, undefined, {}]) {
          const nu = decide({ role, permissions: permissions as Permissions | null | undefined }, gate, cls).allowed;
          // public routes never reach the gate; skip them
          if (cls?.kind === "public") continue;
          // POST /pos/auth/switch-store has no requirePosRole: it refuses staff itself (auth/session.ts); the map only documents it
          if (b.roles === null && cls?.kind === "owner_only") continue;
          if (nu !== old) diffs.push(`${b.method} ${b.path} old=${old} new=${nu} perms=${JSON.stringify(permissions)}`);
        }
      }
      assert.deepEqual(diffs, []);
    });
  }
  it("the owner always passes, even on owner-only gates", () => {
    for (const b of baseline) assert.equal(decideRequest(null, (b.roles ?? []) as PosStaffRole[], b.method, concretePath(b.path)).allowed, true);
  });
  it("a gate with no role is owner only for staff whatever the map says", () => {
    for (const role of ROLES) assert.equal(decide({ role, permissions: { settings: true } }, [], { kind: "key", key: "settings" }).allowed, false);
  });
  it("an unmapped route keeps the role-list check", () => {
    assert.equal(decide({ role: "cashier" }, ["manager"], null).allowed, false);
    assert.equal(decide({ role: "manager" }, ["manager"], null).allowed, true);
  });
});

describe("overrides", () => {
  it("grant and remove access, and the denial names the permission", () => {
    const route = ["POST", "/pos/sales/x/cancel"] as const;
    assert.deepEqual(decideRequest({ role: "cashier" }, ["manager"], ...route), { allowed: false, permission: "sale_cancel" });
    assert.equal(decideRequest({ role: "cashier", permissions: { sale_cancel: true } }, ["manager"], ...route).allowed, true);
    assert.equal(decideRequest({ role: "manager", permissions: { sale_cancel: false } }, ["manager"], ...route).allowed, false);
  });
  it("an explicit override beats a route's base roles; without one the base roles decide", () => {
    const del = ["DELETE", "/pos/finance/expenses/x"] as const; // expenses, base manager only
    assert.equal(decideRequest({ role: "repair" }, ["manager"], ...del).allowed, false);
    assert.equal(decideRequest({ role: "repair", permissions: { expenses: true } }, ["manager"], ...del).allowed, true);
  });
  it("no permission ever reaches an owner-only route", () => {
    const all = Object.fromEntries(PERMISSION_KEYS.map((k) => [k, true])) as Permissions;
    for (const b of baseline) {
      const cls = classifyPosRoute(b.method, concretePath(b.path));
      if (cls?.kind !== "owner_only") continue;
      for (const role of ROLES) assert.equal(decide({ role, permissions: all }, ["manager", "cashier", "repair"], cls).allowed, false, `${b.method} ${b.path}`);
    }
    for (const role of ROLES) assert.equal(merchantAccessAllowed({ role, permissions: all }, "account").allowed, false);
  });
  it("the middleware answers 403 with the permission", async () => {
    const app = new Hono<any>();
    app.use("*", async (c, next) => {
      c.set("pos", { storeId: "s", sessionId: "x", staff: { id: "1", role: "cashier", name: "n", permissions: null } });
      await next();
    });
    app.post("/pos/sales/:id/cancel", requirePosRole("manager"), (c) => c.json({ ok: true }));
    const res = await app.request("/pos/sales/9/cancel", { method: "POST" });
    assert.equal(res.status, 403);
    assert.deepEqual(await res.json(), { error: "Access denied. Required: owner or manager", code: "pos_role_denied", permission: "sale_cancel" });
  });
});

describe("merchant access by POS token", () => {
  it("matches the old role rules with no overrides", () => {
    for (const role of ROLES) {
      assert.equal(merchantAccessAllowed({ role }, "orders").allowed, role !== "repair");
      assert.equal(merchantAccessAllowed({ role }, "manage").allowed, role === "manager");
      assert.equal(merchantAccessAllowed({ role }, "account").allowed, false);
    }
    for (const a of ["orders", "manage", "account"] as const) assert.equal(merchantAccessAllowed(null, a).allowed, true);
  });
  it("follows online_orders / online_manage overrides", () => {
    assert.equal(merchantAccessAllowed({ role: "repair", permissions: { online_orders: true } }, "orders").allowed, true);
    assert.equal(merchantAccessAllowed({ role: "cashier", permissions: { online_manage: true } }, "manage").allowed, true);
  });
});

describe("see_costs and the day profit", () => {
  it("costs: owner and managers only by default; see_costs decides otherwise", () => {
    assert.deepEqual([null, "manager", "cashier", "repair"].map((r) => canSeeCosts(r ? { role: r as PosStaffRole } : null)), [true, true, false, false]);
    assert.equal(canSeeCosts({ role: "cashier", permissions: { see_costs: true } }), true);
    assert.equal(canSeeCosts({ role: "manager", permissions: { see_costs: false } }), false);
    assert.equal(costAccess("cashier", { see_costs: true }), true);
    assert.equal(costAccess("manager", { see_costs: false }), false);
    assert.equal(costAccess("repair"), false);
  });
  it("day profit keeps today's rule (only cashiers were denied) unless see_costs is set", () => {
    assert.deepEqual(["manager", "cashier", "repair"].map((r) => canSeeDayProfit({ role: r as PosStaffRole })), [true, false, true]);
    assert.equal(canSeeDayProfit({ role: "repair", permissions: { see_costs: false } }), false);
    assert.equal(canSeeDayProfit({ role: "cashier", permissions: { see_costs: true } }), true);
  });
});

describe("offline gates follow the same keys", () => {
  it("catalog writes", () => {
    assert.equal(canWriteCatalog("cashier", { products_manage: true }), true);
    assert.equal(canWriteCatalog("manager", { products_manage: false }), false);
    assert.equal(canWriteCatalog("cashier", { stock_adjust: true }, "stock_adjust"), true);
  });
  it("money kinds: same answer as the old role lists with no overrides, overrides decide otherwise", () => {
    const OLD: Record<string, "any" | PosStaffRole[]> = {
      "customer.create": "any", "customer.update": "any", "customer.delete": "any", "customer.payment": "any", "customer.remind": "any",
      "customer.writeoff": ["manager", "repair"], "customer.payment.void": ["manager", "repair"],
      "expense.create": ["manager", "repair"], "expense.update": ["manager", "repair"], "expense.delete": ["manager"],
      "income.create": ["manager", "repair"], "income.update": ["manager", "repair"], "income.delete": ["manager", "repair"],
      "finance_category.create": ["manager", "repair"], "finance_category.update": ["manager", "repair"], "finance_category.delete": ["manager", "repair"],
    };
    for (const [kind, g] of Object.entries(OLD)) for (const role of ROLES) assert.equal(canDo(kind, role), g === "any" || g.includes(role), `${kind} ${role}`);
    assert.equal(canDo("expense.create", "cashier", { expenses: true }), true);
    assert.equal(canDo("customer.create", "manager", { customers: false }), false);
    assert.equal(canDo("customer.writeoff", null), true);
  });
  it("api.call allowlist: the author check equals the old role list with no overrides", () => {
    for (const rule of API_CALL_ALLOWLIST) {
      const path = rule.pattern.replace(/:[A-Za-z]+/g, "x");
      for (const role of ROLES) assert.equal(authorMay({ role, permissions: null }, rule, path), rule.roles.includes(role), `${rule.method} ${rule.pattern} ${role}`);
      assert.equal(authorMay({ role: null }, rule, path), true);
    }
  });
  it("api.call: an override of the author's permission is honoured", () => {
    const rule = API_CALL_ALLOWLIST.find((r) => r.pattern === "/pos/cash/movements")!;
    assert.equal(authorMay({ role: "repair", permissions: { cash_drawer: true } }, rule, "/pos/cash/movements"), true);
    assert.equal(authorMay({ role: "manager", permissions: { cash_drawer: false } }, rule, "/pos/cash/movements"), false);
  });
});

describe("search kinds", () => {
  it("with no overrides each role gets exactly the kinds it had", () => {
    for (const role of ROLES) assert.deepEqual(kindsForStaff({ role }), kindsForRole(role), role);
    assert.deepEqual(kindsForStaff(null), [...SEARCH_KINDS]);
  });
});

describe("staff administration guards", () => {
  const mgr = { role: "manager" as const };
  it("a plain manager can still add / edit / delete any staff (holds every key)", () => {
    for (const role of ROLES) assert.deepEqual(checkStaffWrite(mgr, { sendsOwnerFields: false, before: { role }, after: { role } }), { ok: true });
  });
  it("a non-owner sending title or permissions gets owner_only", () => {
    assert.deepEqual(checkStaffWrite(mgr, { sendsOwnerFields: true }), { ok: false, code: "owner_only" });
  });
  it("nobody can lift someone above what they hold", () => {
    const limited = { role: "manager" as const, permissions: { reports: false } };
    assert.deepEqual(checkStaffWrite(limited, { sendsOwnerFields: false, after: { role: "manager" } }), { ok: false, code: "pos_role_denied", permission: "reports" });
    // a cashier with staff_manage cannot edit or create a manager
    const clerk = { role: "cashier" as const, permissions: { staff_manage: true } };
    assert.equal(checkStaffWrite(clerk, { sendsOwnerFields: false, before: { role: "manager" }, after: { role: "manager" } }).ok, false);
    assert.equal(checkStaffWrite(clerk, { sendsOwnerFields: false, before: { role: "cashier" }, after: { role: "manager" } }).ok, false);
    assert.equal(checkStaffWrite(clerk, { sendsOwnerFields: false, before: { role: "cashier" }, after: { role: "cashier" } }).ok, true); // editing a plain cashier: the clerk holds all of its keys
  });
  it("the owner is unrestricted", () => {
    assert.deepEqual(checkStaffWrite(null, { sendsOwnerFields: true, after: { role: "manager" } }), { ok: true });
  });
  it("effectiveOf lists the effective keys", () => {
    assert.ok(effectiveOf("cashier", { sale_cancel: true }).includes("sale_cancel"));
    assert.ok(!effectiveOf("cashier", { till_sell: false }).includes("till_sell"));
  });
  it("keyAllowed is the shared rule", () => {
    assert.equal(keyAllowed({ role: "cashier" }, { kind: "key", key: "till_sell" }), true);
  });
});
