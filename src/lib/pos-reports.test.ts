import assert from "node:assert/strict";
import { test } from "node:test";
import { buildReportDigest, cleanReportHtml, netSaleAmount, parseRangeDate, reportLanguageName, safeTimeZone } from "./pos-reports";

test("netSaleAmount subtracts the sale discount", () => {
  assert.equal(netSaleAmount({ total_amount: 100, discount: 10 }), 90);
});

test("buildReportDigest: revenue, cogs from item cost, per-product totals", () => {
  const d = buildReportDigest({
    days: 30,
    sales: [
      {
        sale_date: "2026-11-28T10:00:00Z",
        total_amount: 100,
        discount: 10,
        items: [{ product_id: "p1", product_title: "A", quantity: 2, price: 50, unit_cost: 30 }],
      },
      {
        sale_date: "2026-11-29T10:00:00Z",
        total_amount: 50,
        discount: 0,
        items: [{ product_id: "p1", product_title: "A", quantity: 1, price: 50, unit_cost: 30 }],
      },
    ],
    expenses: [{ description: "rent", amount: 20, expense_date: "2026-11-29T09:00:00Z" }],
    purchaseOrders: [{ order_date: "2026-11-01T00:00:00Z", total_cost: 500, status: "completed" }],
    stockByProduct: new Map([["p1", 4]]),
  });
  assert.equal(d.sales.revenue, 140);
  assert.equal(d.profit.gross, 140 - 90); // cogs = 3 * 30
  assert.equal(d.profit.net, 30);
  assert.deepEqual(d.products, [{ name: "A", quantity_sold: 3, revenue: 150, current_stock: 4 }]);
  assert.equal(d.daily_revenue.length, 2);
});

test("buildReportDigest falls back to purchase-order cost when no item costs", () => {
  const d = buildReportDigest({
    days: 7,
    sales: [{ sale_date: "2026-11-29T10:00:00Z", total_amount: 100, discount: 0, items: [{ product_id: null, product_title: "X", quantity: 1, price: 100, unit_cost: null }] }],
    expenses: [],
    purchaseOrders: [
      { order_date: "2026-11-20T00:00:00Z", total_cost: 40, status: "completed" },
      { order_date: "2026-11-21T00:00:00Z", total_cost: 999, status: "cancelled" },
    ],
    stockByProduct: new Map(),
  });
  assert.equal(d.profit.gross, 60);
  assert.equal(d.products[0].current_stock, null);
});

test("cleanReportHtml strips fences and prose", () => {
  assert.equal(cleanReportHtml("Sure!\n```html\n<h2>Hi</h2>\n```"), "<h2>Hi</h2>");
  assert.equal(cleanReportHtml("intro <p>x</p> outro"), "<p>x</p>");
  assert.equal(cleanReportHtml("no markup"), "");
});

test("misc helpers", () => {
  assert.equal(reportLanguageName("fr"), "French");
  assert.equal(parseRangeDate("garbage"), undefined);
  assert.ok(parseRangeDate("2026-11-29"));
  assert.equal(safeTimeZone("Nope/Zone"), "Africa/Algiers");
  assert.equal(safeTimeZone("Europe/Paris"), "Europe/Paris");
});
