import assert from "node:assert/strict";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { toolsForRole, isWriteTool, type McpContext, type StaffRole } from "../mcp/registry";
import { buildMcpServer } from "../mcp/server";
import { ALL_TOOLS } from "../mcp/tools";
import { POS_TOOLS } from "../mcp/tools/pos";
import { MAX_ADJUST_AMOUNT, adjustAmountSchema, frozenAdjustRefusal, aggregatePosStores, flexyOrderView, flexySummary, posSalesSummary, posSaleView } from "../mcp/tools/pos-helpers";
import { isOpenFlexyStatus } from "./flexy-admin";
import { adjustDecisionMessage } from "./merchant-wallet-admin";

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

test("pos tools: unique names, terse descriptions, explicit roles", () => {
  assert.equal(new Set(ALL_TOOLS.map((t) => t.name)).size, ALL_TOOLS.length);
  for (const t of POS_TOOLS) {
    assert.ok(t.roles && t.roles.length, t.name);
    assert.ok(t.description.length <= 300, `${t.name} ${t.description.length}`);
    if (isWriteTool(t)) assert.ok(t.write!.destructive, `${t.name} moves money`);
  }
  assert.equal(POS_TOOLS.filter(isWriteTool).length, 2);
});

test("pos tools: role filtering (no hr/support, writes finance only)", () => {
  const vis = (r: StaffRole) => toolsForRole(POS_TOOLS, r).map((t) => t.name);
  assert.equal(vis("hr_admin").length, 0);
  assert.equal(vis("support_admin").length, 0);
  assert.ok(vis("finance_admin").includes("adjust_merchant_wallet"));
  assert.ok(!vis("ops_admin").includes("adjust_merchant_wallet"));
  assert.ok(!vis("commerce_admin").includes("refresh_flexy_order"));
  assert.ok(vis("ops_admin").includes("list_flexy_orders"));
});

test("pos tools: write tools describe dry-run and are listed via the MCP server", async () => {
  const c = await connect("finance_admin");
  const { tools } = await c.listTools();
  const w = tools.find((t) => t.name === "refresh_flexy_order")!;
  assert.match(w.description!, /Dry-run unless confirm=true\./);
  assert.ok((w.inputSchema.required as string[]).includes("reason"));
  await c.close();
});

test("aggregatePosStores: staff by role, latest session, never-active last", () => {
  const out = aggregatePosStores(
    [
      { store_id: "a", role: "cashier", is_active: true },
      { store_id: "a", role: "cashier", is_active: true },
      { store_id: "a", role: "manager", is_active: false },
      { store_id: "b", role: "manager", is_active: true },
      { store_id: "c", role: "repair", is_active: true },
    ],
    [
      { store_id: "a", last_used_at: "2026-11-01T10:00:00Z", created_at: "2026-10-01T00:00:00Z" },
      { store_id: "a", last_used_at: null, created_at: "2026-11-05T00:00:00Z" },
      { store_id: "b", last_used_at: "2026-11-10T00:00:00Z", created_at: "2026-11-10T00:00:00Z" },
    ]
  );
  assert.deepEqual(out.map((s) => s.store_id), ["b", "a", "c"]);
  assert.deepEqual(out[1], { store_id: "a", staff_active: 2, staff_by_role: { cashier: 2 }, sessions: 2, last_active_at: "2026-11-05T00:00:00Z" });
  assert.equal(out[2].last_active_at, null);
});

test("posSalesSummary: cancelled sales are excluded from takings and counted with refunds", () => {
  const s = posSalesSummary([
    { store_id: "a", total_amount: 1000, discount: 50, payment_type: "cash", cancelled_at: null },
    { store_id: "a", total_amount: "500.5", discount: 0, payment_type: "credit", cancelled_at: null },
    { store_id: "b", total_amount: 300, discount: 0, payment_type: "cash", cancelled_at: "2026-11-02", refund_cash: 200, refund_credit: 100 },
  ]);
  assert.equal(s.sales, 2);
  assert.equal(s.sales_amount, 1500.5);
  assert.equal(s.discounts, 50);
  assert.deepEqual(s.by_payment_type, { cash: { count: 1, amount: 1000 }, credit: { count: 1, amount: 500.5 } });
  assert.equal(s.cancelled, 1);
  assert.equal(s.refunded_cash, 200);
  assert.equal(s.refunded_credit, 100);
  assert.equal(s.stores, 2);
});

test("posSaleView: allowlist, status and numeric coercion", () => {
  const v = posSaleView({ id: "1", store_id: "s", receipt_no: "AB12", total_amount: "10.50", amount_paid: "10", payment_type: "cash", sale_date: "d", cancelled_at: "x", refund_cash: "5", secret: "no", staff_id: "z" });
  assert.equal(v.status, "cancelled");
  assert.equal(v.total_amount, 10.5);
  assert.equal(v.refund_cash, 5);
  assert.equal(v.refund_credit, null);
  assert.ok(!("secret" in v) && !("staff_id" in v));
});

test("flexySummary: failure rate over closed orders, margin only where cost is known", () => {
  const r = flexySummary([
    { status: "sent", kind: "topup", operator: "mobilis", face_value: 1000, price: 980, provider_amount: 970 },
    { status: "sent", kind: "voucher", operator: "ooredoo", face_value: 500, price: 490, provider_amount: null },
    { status: "failed", kind: "topup", operator: "mobilis", face_value: 200, price: 196, provider_amount: null },
    { status: "refunded", kind: "topup", operator: "djezzy", face_value: 200, price: 196, provider_amount: null },
    { status: "pending", kind: "topup", operator: "djezzy", face_value: 100, price: 98, provider_amount: null },
  ]);
  assert.equal(r.orders, 5);
  assert.equal(r.open, 1);
  assert.equal(r.failed, 2);
  assert.equal(r.failure_rate, 0.5);
  assert.equal(r.sent_face_value, 1500);
  assert.equal(r.sent_merchant_price, 1470);
  assert.equal(r.blink_margin, 10);
  assert.equal(r.sent_provider_cost, 970);
  assert.deepEqual(r.by_operator.mobilis, { count: 1, amount: 1000 });
  assert.equal(flexySummary([]).failure_rate, 0);
});

test("flexyOrderView: never exposes phone, serial, key or payload", () => {
  const v: any = flexyOrderView({
    id: "o", merchant_id: "m", store_id: "s", kind: "topup", operator: "mobilis", status: "sent", face_value: "1000", price: "980", provider_amount: "970",
    phone: "0555123456", voucher_key: "K", voucher_serial: "S", customer_name: "C", idempotency_key: "i", provider_payload: { queue_id: "q-1", http_status: 500 },
  });
  assert.equal(v.chargily_queue_id, "q-1");
  assert.equal(v.request_number, "o");
  assert.equal(v.price, 980);
  const json = JSON.stringify(v);
  for (const bad of ["0555123456", "voucher_key", "voucher_serial", "customer_name", "idempotency", "http_status", "phone"]) assert.ok(!json.includes(bad), bad);
});

test("flexy refresh + wallet adjust guards", () => {
  assert.ok(isOpenFlexyStatus("pending") && isOpenFlexyStatus("unknown"));
  for (const s of ["sent", "failed", "rejected", "expired", "refunded"]) assert.ok(!isOpenFlexyStatus(s), s);
  assert.match(adjustDecisionMessage("adjust_limit_exceeded"), /above your limit/);
  assert.match(adjustDecisionMessage("insufficient_funds"), /below 0/);
  assert.equal(adjustDecisionMessage("invalid_amount"), "Invalid amount");
});

test("adjust amount bounds + frozen refusal", () => {
  assert.ok(adjustAmountSchema.safeParse(500).success && adjustAmountSchema.safeParse(-500.5).success);
  assert.ok(adjustAmountSchema.safeParse(MAX_ADJUST_AMOUNT).success);
  for (const bad of [0, NaN, Infinity, -Infinity, MAX_ADJUST_AMOUNT + 1, -MAX_ADJUST_AMOUNT - 1]) assert.ok(!adjustAmountSchema.safeParse(bad).success, String(bad));
  assert.match(frozenAdjustRefusal(true)!, /frozen/);
  assert.equal(frozenAdjustRefusal(false), null);
});
