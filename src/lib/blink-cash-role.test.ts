import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { cashCallerRole, cashWalletRole, listScope, transactionViewer, walletRoleFor } from "./blink-cash-role";

const ME = "11111111-1111-1111-1111-111111111111";
const AGENT = "22222222-2222-2222-2222-222222222222";

describe("walletRoleFor / cashWalletRole", () => {
  it("a rider, a customer and a merchant own a Blink Cash wallet", () => {
    assert.equal(walletRoleFor("rider"), "rider");
    assert.equal(walletRoleFor("customer"), "customer");
    assert.equal(walletRoleFor("merchant"), "merchant");
    for (const r of ["agent", "", null, undefined]) assert.equal(walletRoleFor(r), null);
  });

  it("cashWalletRole (after requireRole) is the customer wallet for a customer, the rider wallet otherwise", () => {
    assert.equal(cashWalletRole("customer"), "customer");
    assert.equal(cashWalletRole("rider"), "rider");
  });
});

describe("listScope", () => {
  it("scopes a rider / customer to their own rows on the active role's wallet", () => {
    assert.deepEqual(listScope("rider"), { column: "user_id", walletRole: "rider" });
    assert.deepEqual(listScope("customer"), { column: "user_id", walletRole: "customer" });
  });

  it("scopes an agent by agent_id with no wallet filter, and gives other roles nothing", () => {
    assert.deepEqual(listScope("merchant"), { column: "user_id", walletRole: "merchant" });
    assert.deepEqual(listScope("agent"), { column: "agent_id" });
    assert.equal(listScope("admin"), null);
  });
});

describe("transactionViewer", () => {
  const riderRow = { user_id: ME, agent_id: AGENT, wallet_role: "rider" };
  const customerRow = { user_id: ME, agent_id: AGENT, wallet_role: "customer" };

  it("an account that is rider + customer sees each row only under the matching active role", () => {
    assert.equal(transactionViewer({ id: ME, role: "rider" }, riderRow), "owner");
    assert.equal(transactionViewer({ id: ME, role: "customer" }, customerRow), "owner");
    assert.equal(transactionViewer({ id: ME, role: "customer" }, riderRow), null);
    assert.equal(transactionViewer({ id: ME, role: "rider" }, customerRow), null);
  });

  it("a row without wallet_role is a rider row (older data)", () => {
    assert.equal(transactionViewer({ id: ME, role: "rider" }, { user_id: ME }), "owner");
    assert.equal(transactionViewer({ id: ME, role: "customer" }, { user_id: ME }), null);
  });

  it("the agent sees the rows they processed, of either wallet; strangers and other roles see none", () => {
    assert.equal(transactionViewer({ id: AGENT, role: "agent" }, riderRow), "agent");
    assert.equal(transactionViewer({ id: AGENT, role: "agent" }, customerRow), "agent");
    assert.equal(transactionViewer({ id: "other", role: "agent" }, customerRow), null);
    assert.equal(transactionViewer({ id: "other", role: "customer" }, customerRow), null);
    assert.equal(transactionViewer({ id: ME, role: "merchant" }, customerRow), null);
  });
});

describe("20261219120000_blink_cash_customer_wallet.sql", () => {
  const sql = readFileSync(new URL("../../supabase/migrations/20261219120000_blink_cash_customer_wallet.sql", import.meta.url), "utf8");
  const body = (fn: string) => {
    const start = sql.indexOf(`create or replace function public.${fn}(`);
    assert.ok(start >= 0, `${fn} is defined`);
    return sql.slice(start, sql.indexOf("\n$$;", start));
  };

  it("settle and reverse post to the row's wallet, never a hard-coded rider", () => {
    for (const fn of ["blink_cash_settle", "blink_cash_reverse"]) {
      assert.ok(!body(fn).includes("'rider'"), `${fn} has no 'rider' literal`);
      assert.ok(body(fn).includes("t.wallet_role"), `${fn} reads the row's wallet_role`);
    }
  });

  it("the create functions lock the requested wallet, and the usage check counts that wallet only", () => {
    for (const fn of ["blink_cash_create_withdrawal", "blink_cash_create_deposit"]) {
      assert.ok(body(fn).includes("blink_wallet_lock(p_user, p_wallet_role::public.user_role)"), fn);
      assert.ok(body(fn).includes("p_wallet_role)"), `${fn} passes the role to the usage check`);
    }
    assert.equal((body("blink_cash_check_usage").match(/t\.wallet_role = p_wallet_role/g) ?? []).length, 2);
  });
});

describe("staff wallet actions target the wallet by its own role", () => {
  const actions = readFileSync(new URL("./blink-cash-staff-actions.ts", import.meta.url), "utf8");
  const routes = readFileSync(new URL("../routes/blink-cash/admin-wallets.ts", import.meta.url), "utf8");

  it("findWallet always filters on the role and the wallet writes use it, never a hard-coded rider", () => {
    const wallets = actions.slice(actions.indexOf("// ─── Wallets (rider + customer)"), actions.indexOf("// ─── Offers"));
    assert.match(wallets, /\.eq\("role", role\)/);
    assert.match(wallets, /p_role: role,/);
    assert.match(wallets, /\{ user_id: userId, role, status: "frozen"/);
    assert.doesNotMatch(wallets, /p_role: "rider"/);
    assert.doesNotMatch(wallets, /role: "rider", status/);
  });

  it("the admin routes pass ?role through to every wallet action and default to rider", () => {
    for (const fn of ["adjustWallet", "freezeWallet", "unfreezeWallet", "findWallet"]) assert.match(routes, new RegExp(`${fn}\\(.*role \\?\\? "rider"`));
    assert.match(routes, /\.eq\("role", role \?\? "rider"\)/);
  });
});

describe("cashCallerRole", () => {
  const pos = { storeId: "s1", sessionId: "x1", staff: null };
  it("a POS session acts on the merchant wallet whatever the account's active role", () => {
    assert.equal(cashCallerRole({ role: "customer" }, pos), "merchant");
    assert.equal(cashCallerRole({ role: "agent" }, pos), "merchant");
    assert.equal(cashWalletRole(cashCallerRole({ role: "rider" }, pos)), "merchant");
    assert.deepEqual(listScope(cashCallerRole({ role: "agent" }, pos)), { column: "user_id", walletRole: "merchant" });
  });
  it("the app acts as its active role", () => {
    assert.equal(cashCallerRole({ role: "customer" }, undefined), "customer");
    assert.equal(cashCallerRole({ role: "agent" }, undefined), "agent");
  });
});
