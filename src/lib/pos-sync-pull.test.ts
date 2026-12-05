import assert from "node:assert/strict";
import { describe, it } from "node:test";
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
  tillStaffRow,
  tombstoneResync,
} from "./pos-sync-pull";

describe("pos-sync-pull", () => {
  it("asks for another page only when this one is full", () => {
    const full = Array.from({ length: PULL_PAGE }, (_, i) => ({ id: `id-${i}` }));
    assert.equal(nextPage(full), `id-${PULL_PAGE - 1}`);
    assert.equal(nextPage(full.slice(1)), null);
    assert.equal(nextPage([]), null);
  });

  it("gives the till a product without any cost field", () => {
    const row = tillProductRow({
      id: "p1", title: "Milk", image: "", photos: ["a.jpg"], category: "Dairy", barcode: "111", price: 120, pos_price: 110,
      cost_price: 80, stock: "8.000", min_stock: 2, sale_unit: "EACH", updated_at: "2026-12-06T10:00:00Z",
      barcodes: [{ code: "222", created_at: "2026-01-02" }, { code: "111", created_at: "2026-01-01" }],
    });
    assert.deepEqual(row, {
      id: "p1", title: "Milk", image: "a.jpg", category: "Dairy", barcodes: ["111", "222"], price: 110,
      stock: 8, min_stock: 2, sale_unit: "each", updated_at: "2026-12-06T10:00:00Z",
    });
    assert.equal("cost_price" in row, false);
  });
  it("gives the till a staff member's PIN verifier only while they are active", () => {
    const row = { id: "s1", name: "Amine", role: "cashier", is_active: true, pin_hash: "scrypt$aa$bb", pin_failed_attempts: 3, updated_at: "u" };
    assert.deepEqual(tillStaffRow(row), { id: "s1", name: "Amine", role: "cashier", is_active: true, pin_verifier: "scrypt$aa$bb", updated_at: "u" });
    assert.equal(tillStaffRow({ ...row, is_active: false }).pin_verifier, null);
  });

  it("asks for a full resync only when the last allowed tombstone page is full", () => {
    assert.equal(tombstoneResync(1, 0), false);
    assert.equal(tombstoneResync(1, TOMBSTONE_PAGE), false); // more pages may follow
    assert.equal(tombstoneResync(TOMBSTONE_MAX_PAGES, TOMBSTONE_PAGE - 1), false);
    assert.equal(tombstoneResync(TOMBSTONE_MAX_PAGES, TOMBSTONE_PAGE), true);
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
    assert.deepEqual(recent.items, [{ id: "i1", product_title: "Rice", unit: "kg", quantity: 2.5, price: 40, discount: 0 }]);
    assert.equal(recent.total_amount, 100);
    assert.deepEqual(tillCustomerSaleRow(sale("2026-06-01T10:00:00Z"), start).items, []);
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
});
