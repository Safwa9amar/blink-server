import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { SUPPLIER_PULL_PAGE, toLocalDirectPurchase, toLocalPurchaseOrder, toLocalSupplier } from "./pos-sync-supplier-pull";
import { CATALOG_PULL_PAGE, costAccess, toCostRow, toLocalBatch, toLocalMovement } from "./pos-sync-catalog-pull";
import {
  PULL_PAGE,
  PULL_TABLES,
  TOMBSTONE_MAX_PAGES,
  TOMBSTONE_PAGE,
  nextPage,
  tillCustomerSaleRow,
  tillPaymentRow,
  tillProductRow,
  tillRepairRow,
  tillSettingsRow,
  isMissingOwnerPinTable,
  tillStaffRow,
  tombstoneResync,
} from "./pos-sync-pull";

const productRow = {
  id: "p1", title: "Milk", image: "", photos: ["a.jpg"], category: "Dairy", barcode: "111", price: 120, pos_price: 110, cost_price: 80, stock: "8.000",
  min_stock: 2, sale_unit: "EACH", updated_at: "2026-12-06T10:00:00Z", created_at: "2026-01-01T00:00:00Z", description: "1 L", brand: "Candia",
  production_date: null, expiry_date: "2026-12-30", is_available: true, review_status: "approved", review_note: null, suggested_price: null,
  blink_price: 120, suggestion_status: null, library_product_id: null, barcodes: [{ code: "222", created_at: "2" }, { code: "111", created_at: "1" }],
};

describe("pos-sync-pull", () => {
  it("adds owner_pin_verifier to the settings row (null when unset)", () => {
    const store = { id: "st", name: "Shop", logo: null, phone: "+213", pos_settings: {} };
    assert.deepEqual(tillSettingsRow(store, "scrypt$aa$bb"), { ...store, owner_pin_verifier: "scrypt$aa$bb" });
    assert.equal(tillSettingsRow(store, null).owner_pin_verifier, null);
    assert.equal(tillSettingsRow(store, undefined).owner_pin_verifier, null);
  });
  it("recognises a missing pos_owner_pins table", () => {
    assert.equal(isMissingOwnerPinTable({ code: "42P01" }), true);
    assert.equal(isMissingOwnerPinTable({ message: "Could not find the table 'public.pos_owner_pins' in the schema cache" }), true);
    assert.equal(isMissingOwnerPinTable({ code: "23505", message: "dup" }), false);
    assert.equal(isMissingOwnerPinTable(null), false);
  });
  it("asks for another page only when this one is full", () => {
    const full = Array.from({ length: PULL_PAGE }, (_, i) => ({ id: `id-${i}` }));
    assert.equal(nextPage(full), `id-${PULL_PAGE - 1}`);
    assert.equal(nextPage(full.slice(1)), null);
    assert.equal(nextPage([]), null);
  });

  it("sends carton and price-level fields, with carton codes out of `barcodes`", () => {
    const row = tillProductRow({
      ...productRow, pack_qty: "12.000", pack_price: "1200.00", price_2: "105.00", price_3: null,
      barcodes: [{ code: "111", created_at: "1", is_pack: false }, { code: "999", created_at: "2", is_pack: true }, { code: "222", created_at: "3", is_pack: false }],
    });
    assert.deepEqual([row.barcodes, row.pack_barcodes, row.pack_qty, row.pack_price, row.price_2, row.price_3], [["111", "222"], ["999"], 12, 1200, 105, null]);
    // A carton code can never leak into the unit list, even when it is the product's primary column.
    const odd = tillProductRow({ ...productRow, barcode: "999", barcodes: [{ code: "999", created_at: "1", is_pack: true }, { code: "111", created_at: "2" }] });
    assert.deepEqual([odd.barcodes, odd.pack_barcodes], [["111"], ["999"]]);
  });

  it("gives the till every editable field of a product and still no cost field", () => {
    const row = tillProductRow(productRow);
    assert.deepEqual(row, {
      id: "p1", title: "Milk", image: "a.jpg", category: "Dairy", barcodes: ["111", "222"], pack_barcodes: [], price: 110, stock: 8, min_stock: 2, sale_unit: "each", updated_at: "2026-12-06T10:00:00Z",
      description: "1 L", photos: ["a.jpg"], brand: "Candia", pos_price: 110, pack_qty: null, pack_price: null, price_2: null, price_3: null, online_price: 120, blink_price: 120, production_date: null, expiry_date: "2026-12-30",
      is_available: true, review_status: "approved", review_note: null, suggested_price: null, suggestion_status: null, library_product_id: null, created_at: "2026-01-01T00:00:00Z",
    });
    assert.equal("cost_price" in row, false);
    assert.equal(JSON.stringify(row).includes("80"), false, "the cost value 80 must not appear anywhere in the till's row");
  });
  it("gives the till a staff member's PIN verifier only while they are active", () => {
    const row = { id: "s1", name: "Amine", role: "cashier", is_active: true, pin_hash: "scrypt$aa$bb", pin_failed_attempts: 3, updated_at: "u" };
    assert.deepEqual(tillStaffRow(row), { id: "s1", name: "Amine", role: "cashier", title: null, permissions: null, is_active: true, pin_verifier: "scrypt$aa$bb", updated_at: "u" });
    assert.equal(tillStaffRow({ ...row, is_active: false }).pin_verifier, null);
  });

  it("asks for a full resync only when the last allowed tombstone page is full", () => {
    assert.equal(tombstoneResync(1, 0), false);
    assert.equal(tombstoneResync(1, TOMBSTONE_PAGE), false); // more pages may follow
    assert.equal(tombstoneResync(TOMBSTONE_MAX_PAGES, TOMBSTONE_PAGE - 1), false);
    assert.equal(tombstoneResync(TOMBSTONE_MAX_PAGES, TOMBSTONE_PAGE), true);
  });

  it("builds a cost row from the product and the batch summary", () => {
    assert.deepEqual(
      toCostRow({ id: "p1", cost_price: "80.00", updated_at: "u" }, { avg_cost: "82.50", value_at_cost: "660", unknown_qty: "0", next_expiry: "2026-12-30" }),
      { id: "p1", last_cost: 80, avg_cost: 82.5, value_at_cost: 660, unknown_qty: 0, next_expiry: "2026-12-30", updated_at: "u" }
    );
    assert.deepEqual(toCostRow({ id: "p2", cost_price: null, updated_at: "u" }, undefined), { id: "p2", last_cost: null, avg_cost: null, value_at_cost: 0, unknown_qty: 0, next_expiry: null, updated_at: "u" });
  });
  it("shapes a batch and a movement for the till", () => {
    assert.deepEqual(
      toLocalBatch({ id: "b1", product_id: "p1", received_qty: "3", remaining_qty: "3", covered_qty: "0", unit_cost: "80", expiry_date: null, source: "adjustment", source_id: null, supplier_id: null, received_at: "r", updated_at: "u" }),
      { id: "b1", product_id: "p1", received_qty: 3, remaining_qty: 3, covered_qty: 0, unit_cost: 80, expiry_date: null, source: "adjustment", source_id: null, supplier_id: null, received_at: "r", updated_at: "u" }
    );
    const m = toLocalMovement({ id: "m1", product_id: "p1", qty_change: "-1", qty_before: "13", qty_after: "12", reason: "adjustment_out", sub_reason: "damaged", ref_type: null, ref_id: null, uncosted_qty: "0", unknown_cost_qty: "0", cost_total: "80", reversed_at: null, note: "x", staff_id: "s1", staff: { name: "Amine" }, created_at: "c", updated_at: "u" });
    assert.deepEqual([m.qty_change, m.staff_name, m.cost_total], [-1, "Amine", 80]);
  });
  it("cost tables are restricted to the owner and managers and are not part of the normal pull", () => {
    assert.deepEqual([null, "manager", "cashier", "repair"].map((r) => costAccess(r as never)), [true, true, false, false]);
    assert.deepEqual(PULL_TABLES.filter((t) => t.restricted).map((t) => t.name).sort(), ["product_costs", "stock_batches", "stock_movements"]);
    assert.ok(["categories", "id_aliases"].every((n) => PULL_TABLES.some((t) => t.name === n && !t.restricted)));
    assert.equal(new Set(PULL_TABLES.map((t) => t.name)).size, PULL_TABLES.length, "table names are unique");
  });
  it("the catalog tables page like the others", () => {
    assert.equal(CATALOG_PULL_PAGE, PULL_PAGE);
  });
});

describe("daily-money rows", () => {
  it("gives the till a payment with the names already resolved", () => {
    const row = tillPaymentRow(
      { id: "p1", customer_id: "c1", amount: "60.00", payment_date: "2026-12-05T10:00:00Z", notes: null, kind: "payment", voided_at: null, void_reason: null, staff_id: "s1", actor_user_id: null, voided_by_staff_id: null, voided_by_user_id: null, updated_at: "u" },
      (staffId) => (staffId === "s1" ? "Amine" : null)
    );
    assert.deepEqual(row, {
      id: "p1", customer_id: "c1", amount: 60, payment_date: "2026-12-05T10:00:00Z", notes: null, kind: "payment",
      voided_at: null, void_reason: null, recorded_by: "Amine", voided_by: null, updated_at: "u",
    });
  });

  it("keeps a customer sale's lines only inside the window", () => {
    const start = new Date("2026-09-07T00:00:00Z");
    const sale = (sale_date: string) => ({
      id: "s1", customer_id: "c1", receipt_no: "2-000001", sale_date, payment_type: "credit", total_amount: "100.00", discount: "0", amount_paid: "20",
      due_date: null, cancelled_at: null, updated_at: "u",
      pos_sale_items: [{ id: "i1", product_title: "Rice", quantity: "2.500", price: "40", discount: "0", store_products: { sale_unit: "kg" } }],
    });
    const recent = tillCustomerSaleRow(sale("2026-12-01T10:00:00Z"), start);
    assert.deepEqual(recent.items, [{ id: "i1", product_title: "Rice", unit: "kg", quantity: 2.5, returned_quantity: 0, price: 40, discount: 0 }]);
    assert.equal(recent.total_amount, 100);
    // Rows from before the returns migration carry no return fields: they read as 0 / empty.
    assert.equal(recent.returned_amount, 0);
    assert.deepEqual(recent.returns, []);
    assert.deepEqual(tillCustomerSaleRow(sale("2026-06-01T10:00:00Z"), start).items, []);
  });

  it("gives the till the partial returns of a sale", () => {
    const row = tillCustomerSaleRow(
      {
        id: "s1", customer_id: "c1", receipt_no: "R1", sale_date: "2026-12-01T10:00:00Z", payment_type: "credit", total_amount: "100", discount: "0", amount_paid: "20", due_date: null,
        cancelled_at: null, refund_cash: null, refund_credit: null, returned_amount: "30.00", updated_at: "u",
        pos_sale_items: [{ id: "i1", product_title: "Rice", quantity: "10", returned_quantity: "3.000", price: "10", discount: "0", store_products: { sale_unit: "kg" } }],
        pos_sale_returns: [{ id: "r1", created_at: "2026-12-02T10:00:00Z", staff_name: "Amine", reason: "damaged", note: null, restock: false, lines: [{ sale_item_id: "i1", product_id: "p1", title: "Rice", quantity: "3", unit_price: "10", amount: "30" }], amount: "30", refund_cash: "0", refund_credit: "30" }],
      },
      new Date("2026-10-01T00:00:00Z")
    );
    assert.equal(row.returned_amount, 30);
    assert.equal(row.items[0].returned_quantity, 3);
    assert.deepEqual(row.returns, [{ id: "r1", created_at: "2026-12-02T10:00:00Z", staff_name: "Amine", reason: "damaged", note: null, restock: false, lines: [{ sale_item_id: "i1", product_id: "p1", title: "Rice", quantity: 3, unit_price: 10, amount: 30 }], amount: 30, refund_cash: 0, refund_credit: 30 }]);
  });

  it("gives the till a repair with its numbers as numbers", () => {
    assert.deepEqual(
      tillRepairRow({ id: "r1", customer_id: "c1", ticket_number: 7, device_model: "A12", status: "COLLECTED", final_cost: "50.00", credit_amount: "20", collected_at: null, due_date: null, created_at: "c", updated_at: "u", imei: "secret" }),
      { id: "r1", customer_id: "c1", ticket_number: 7, device_model: "A12", status: "COLLECTED", final_cost: 50, credit_amount: 20, collected_at: null, due_date: null, created_at: "c", updated_at: "u" }
    );
  });
});

describe("pull registry", () => {
  it("lists the stage-2 tables, delta unless noted, and tracks deletes where rows can be deleted", () => {
    const by = Object.fromEntries(PULL_TABLES.map((t) => [t.name, t]));
    for (const name of ["customerPayments", "customerSales", "customerRepairs", "expenses", "expenseCategories", "income", "incomeCategories"]) {
      assert.ok(by[name], name);
      assert.ok(!by[name].replace, `${name} is a delta table`);
    }
    assert.equal(by.debtSuppliers.replace, true);
    assert.equal(by.customerPayments.tombstones, "pos_payments");
    assert.equal(by.customerRepairs.tombstones, "pos_repair_jobs");
    assert.equal(by.expenses.tombstones, "pos_expenses");
    assert.equal(by.income.tombstones, "pos_capital_entries");
    assert.equal(by.expenseCategories.tombstones, "pos_expense_categories");
    assert.equal(by.incomeCategories.tombstones, "pos_income_categories");
    assert.equal(by.customerSales.tombstones, undefined);
  });

  it("keeps a cancelled customer sale's reason and refund, and never a cost", () => {
    const row = tillCustomerSaleRow(
      { id: "s1", customer_id: "c1", receipt_no: "2-000001", sale_date: "2026-12-01T10:00:00Z", payment_type: "cash", total_amount: "10", discount: "0", amount_paid: "10", due_date: null,
        cancelled_at: "2026-12-02T10:00:00Z", cancelled_by_name: "Amine", cancel_reason: "returned", cancel_note: null, refund_cash: "10", refund_credit: "0", updated_at: "u",
        pos_sale_items: [{ id: "i1", product_title: "Rice", quantity: "1", price: "10", discount: "0", unit_cost: "7", store_products: null }] },
      new Date("2026-09-07T00:00:00Z")
    );
    assert.equal(row.cancel_reason, "returned");
    assert.equal(row.refund_cash, 10);
    assert.equal(row.items[0].unit, "each");
    assert.equal(JSON.stringify(row).includes("unit_cost"), false);
  });

  it("copies the supplier tables to every role, each with its deletes", () => {
    const wanted: Record<string, string> = {
      suppliers: "pos_suppliers",
      supplier_payments: "pos_supplier_payments",
      supplier_credits: "pos_supplier_credits",
      purchase_orders: "pos_purchase_orders",
      direct_purchases: "pos_direct_purchases",
    };
    for (const [name, tomb] of Object.entries(wanted)) {
      const t = PULL_TABLES.find((x) => x.name === name);
      assert.ok(t, name);
      assert.equal(t!.tombstones, tomb);
      assert.equal(t!.restricted, undefined, `${name} is what the online endpoints give every role`);
      assert.equal(t!.replace, undefined);
    }
    assert.equal(SUPPLIER_PULL_PAGE, PULL_PAGE);
  });

  it("sends numbers as numbers and an order's lines in the order they were added", () => {
    const s = toLocalSupplier({ id: "s", name: "Acme", phone: "1", balance: "70.50", status: "active", monthly_supply_quota: "100", quality_rating: null, created_at: "c", updated_at: "u" });
    assert.equal(s.balance, 70.5);
    assert.equal(s.monthly_supply_quota, 100);
    assert.equal(s.quality_rating, null);
    const po = toLocalPurchaseOrder({
      id: "p", supplier_id: "s", order_date: "d", status: "pending", total_cost: "800", created_at: "c", updated_at: "u",
      items: [{ id: "b", product_id: "x", product_title: "B", quantity: "2", received_quantity: "0", cost_price: "5", created_at: "2" }, { id: "a", product_id: "y", product_title: "A", quantity: "1", received_quantity: "1", cost_price: "3", created_at: "1" }],
    });
    assert.deepEqual(po.items.map((i) => i.id), ["a", "b"]);
    assert.equal(po.items[1].quantity, 2);
    assert.equal(po.total_cost, 800);
    const dp = toLocalDirectPurchase({ id: "d", total_cost: "9", purchase_date: "p", created_at: "c", updated_at: "u", items: [] });
    assert.deepEqual(dp.items, []);
    assert.equal(dp.vendor_name, null);
  });
});
