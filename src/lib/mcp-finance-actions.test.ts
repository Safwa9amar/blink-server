import assert from "node:assert/strict";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { toolsForRole, type McpContext, type StaffRole } from "../mcp/registry";
import { buildMcpServer } from "../mcp/server";
import { ALL_TOOLS } from "../mcp/tools";
import {
  duesRecordRefusal,
  duesSettleRefusal,
  FINANCE_ACTION_TOOLS,
  offerActiveRefusal,
  txnActionRefusal,
  walletFreezeRefusal,
} from "../mcp/tools/finance-actions";
import { checkAdjust } from "./blink-cash-admin";
import { adjustRefusal } from "./blink-cash-staff-actions";

const ctx = (role: StaffRole): McpContext => ({
  tokenId: null,
  user: { id: "00000000-0000-0000-0000-000000000000", first_name: "T", last_name: "T", staff_role: role },
  staffRole: role,
});
async function connect(role: StaffRole) {
  const server = buildMcpServer(ctx(role));
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "0" });
  await Promise.all([server.connect(a), client.connect(b)]);
  return client;
}
const writes = FINANCE_ACTION_TOOLS.filter((t) => t.write);
const reads = FINANCE_ACTION_TOOLS.filter((t) => !t.write);

test("finance action tools: shape, unique names, description limits, finance_admin only", () => {
  assert.equal(writes.length, 12);
  assert.equal(reads.length, 4);
  assert.equal(new Set(ALL_TOOLS.map((t) => t.name)).size, ALL_TOOLS.length);
  for (const t of FINANCE_ACTION_TOOLS) {
    assert.deepEqual(t.roles, ["finance_admin"], t.name);
    assert.ok(t.description.length <= 300, `${t.name} description ${t.description.length}`);
  }
  for (const t of writes) {
    assert.ok(t.description.length <= 300 && t.description.endsWith("Dry-run unless confirm=true."), t.name);
    assert.ok("reason" in t.input && "confirm" in t.input, t.name);
  }
});

test("finance action tools: money movers are destructive", () => {
  const d = (n: string) => writes.find((t) => t.name === n)!.write!.destructive;
  for (const n of ["approve_cash_review", "reject_cash_review", "cancel_cash_transaction", "reverse_cash_transaction", "adjust_rider_wallet", "freeze_rider_wallet", "record_dues_payment", "confirm_dues_payment", "reject_dues_payment", "sync_payment"]) {
    assert.equal(d(n), true, n);
  }
  assert.equal(d("set_cash_offer_active"), false);
  assert.equal(d("unfreeze_rider_wallet"), false);
});

test("finance action tools: role filtering (hr_admin / support / ops see none)", () => {
  const vis = (r: StaffRole) => toolsForRole(FINANCE_ACTION_TOOLS, r).length;
  assert.equal(vis("finance_admin"), FINANCE_ACTION_TOOLS.length);
  assert.equal(vis("super_admin"), FINANCE_ACTION_TOOLS.length);
  for (const r of ["ops_admin", "support_admin", "hr_admin"] as StaffRole[]) assert.equal(vis(r), 0, r);
});

test("transaction action rules", () => {
  assert.equal(txnActionRefusal("approve", "review"), null);
  assert.match(txnActionRefusal("approve", "completed")!, /not awaiting review/);
  assert.equal(txnActionRefusal("approve", "cancelled") !== null, true);
  assert.equal(txnActionRefusal("reject", "review"), null);
  assert.notEqual(txnActionRefusal("reject", "pending"), null);
  assert.equal(txnActionRefusal("cancel", "pending"), null);
  assert.equal(txnActionRefusal("cancel", "review"), null);
  assert.notEqual(txnActionRefusal("cancel", "completed"), null);
  assert.equal(txnActionRefusal("reverse", "completed"), null);
  assert.notEqual(txnActionRefusal("reverse", "reversed"), null);
  assert.notEqual(txnActionRefusal("reverse", "pending"), null);
});

test("wallet freeze / unfreeze rules", () => {
  assert.equal(walletFreezeRefusal("freeze", null), null);
  assert.equal(walletFreezeRefusal("freeze", { status: "active" }), null);
  assert.match(walletFreezeRefusal("freeze", { status: "frozen" })!, /already frozen/);
  assert.match(walletFreezeRefusal("unfreeze", null)!, /no ledger wallet/);
  assert.match(walletFreezeRefusal("unfreeze", { status: "active" })!, /not frozen/);
  assert.equal(walletFreezeRefusal("unfreeze", { status: "frozen" }), null);
});

test("dues settle / record rules", () => {
  assert.equal(duesSettleRefusal({ status: "pending", method: "cash" }, "confirm"), null);
  assert.match(duesSettleRefusal(null, "confirm")!, /not found/);
  assert.match(duesSettleRefusal({ status: "completed", method: "cash" }, "confirm")!, /cannot be confirmed/);
  assert.match(duesSettleRefusal({ status: "cancelled", method: "ccp" }, "reject")!, /cannot be rejected/);
  assert.match(duesSettleRefusal({ status: "pending", method: "edahabia" }, "confirm")!, /gateway/);
  assert.equal(duesRecordRefusal("cash"), null);
  assert.notEqual(duesRecordRefusal("edahabia"), null);
});

test("offer toggle rules", () => {
  assert.equal(offerActiveRefusal({ active: true }, false), null);
  assert.equal(offerActiveRefusal({ active: false }, true), null);
  assert.match(offerActiveRefusal({ active: true }, true)!, /already active/);
  assert.match(offerActiveRefusal({ active: false }, false)!, /already inactive/);
  assert.match(offerActiveRefusal(null, true)!, /not found/);
});

test("adjustRefusal maps checkAdjust decisions like the route did", () => {
  const ok = checkAdjust({ staffRole: "finance_admin", amount: 100, limit: 500, balance: 0 });
  assert.equal(adjustRefusal(ok), null);
  const over = adjustRefusal(checkAdjust({ staffRole: "finance_admin", amount: 900, limit: 500, balance: 0 }))!;
  assert.equal(over.status, 403);
  assert.equal(over.body.code, "adjust_limit_exceeded");
  const neg = adjustRefusal(checkAdjust({ staffRole: "finance_admin", amount: -50, limit: 500, balance: 10 }))!;
  assert.equal(neg.status, 409);
  assert.match(neg.body.error, /below 0/);
  const zero = adjustRefusal(checkAdjust({ staffRole: "finance_admin", amount: 0, limit: 500, balance: 10 }))!;
  assert.equal(zero.status, 400);
  assert.equal(adjustRefusal(checkAdjust({ staffRole: "super_admin", amount: -9999, limit: 500, balance: 1 })), null);
});

test("finance action tools: bad args rejected before any DB access", async () => {
  const c = await connect("super_admin");
  const id = "00000000-0000-0000-0000-000000000001";
  const bad: [string, Record<string, unknown>][] = [
    ["approve_cash_review", { transaction_id: id, reason: "ok ok" }], // reference missing
    ["approve_cash_review", { transaction_id: "nope", reference: "R1", reason: "ok ok" }],
    ["reject_cash_review", { transaction_id: id }], // reason missing
    ["adjust_rider_wallet", { user_id: id, amount: 0, reason: "fix it" }],
    ["adjust_rider_wallet", { user_id: id, amount: 99999999, reason: "fix it" }],
    ["record_dues_payment", { kind: "rider", party_id: id, amount: 10, method: "cash", reason: "fix it" }],
    ["record_dues_payment", { kind: "agent", party_id: id, amount: -5, method: "cash", reason: "fix it" }],
    ["confirm_dues_payment", { kind: "agent", payment_id: "x", reason: "fix it" }],
    ["set_cash_offer_active", { offer_id: id, reason: "fix it" }], // active missing
    ["list_payments", { status: "refunded" }],
    ["list_payments", { provider: "paypal" }],
    ["get_payment", { payment_id: "x" }],
    ["list_flexy_orders", { kind: "sim" }],
  ];
  for (const [name, args] of bad) {
    const res: any = await c.callTool({ name, arguments: args }).catch((e) => ({ isError: true, e }));
    assert.ok(res.isError, `${name} ${JSON.stringify(args)} should fail`);
  }
  await c.close();
});
