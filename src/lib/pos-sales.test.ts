import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  calculateTotals,
  clampDiscount,
  exceedsCreditLimit,
  maxSellablePacks,
  mergeLines,
  toSqlPacks,
  parseDueDateInput,
  parsePosDbError,
  resolveAmountPaid,
  resolveSale,
  validateDueDate,
} from "./pos-sales";

describe("pos sales: totals", () => {
  it("rounds each line before summing (weighted goods)", () => {
    assert.equal(calculateTotals([{ price: 249.99, quantity: 0.35 }]).subtotal, 87.5);
    assert.equal(calculateTotals([{ price: 0.1, quantity: 3 }]).subtotal, 0.3);
  });
  it("clamps a discount into [0, total]", () => {
    assert.equal(clampDiscount(500, 100), 100);
    assert.equal(clampDiscount(-5, 100), 0);
    assert.equal(clampDiscount("abc", 100), 0);
  });
});

describe("pos sales: amount paid", () => {
  it("a blank credit deposit pays nothing, never 'paid in full'", () => {
    assert.deepEqual(resolveAmountPaid("credit", undefined, 270), { amountPaid: 0, change: 0, debt: 270 });
    assert.deepEqual(resolveAmountPaid("credit", NaN, 270), { amountPaid: 0, change: 0, debt: 270 });
  });
  it("caps a credit deposit at the sale value", () => {
    assert.deepEqual(resolveAmountPaid("credit", 1000, 270), { amountPaid: 270, change: 0, debt: 0 });
    assert.deepEqual(resolveAmountPaid("credit", 100, 270), { amountPaid: 100, change: 0, debt: 170 });
  });
  it("cash stores the sale value and returns the change", () => {
    assert.deepEqual(resolveAmountPaid("cash", 5000, 455.5), { amountPaid: 455.5, change: 4544.5, debt: 0 });
    assert.deepEqual(resolveAmountPaid("card", undefined, 80), { amountPaid: 80, change: 0, debt: 0 });
  });
});

describe("pos sales: whole sale", () => {
  it("applies a clamped discount before the paid amount", () => {
    const r = resolveSale([{ price: 90, quantity: 2.5 }, { price: 250.5, quantity: 1 }], "cash", 20, 5000);
    assert.equal(r.totalAmount, 475.5);
    assert.equal(r.discount, 20);
    assert.equal(r.finalAmount, 455.5);
    assert.equal(r.change, 4544.5);
  });
  it("a discount larger than the sale never makes the total negative", () => {
    const r = resolveSale([{ price: 100, quantity: 1 }], "credit", 999, 0);
    assert.equal(r.discount, 100);
    assert.equal(r.finalAmount, 0);
    assert.equal(r.debt, 0);
  });
});

describe("pos sales: credit limit", () => {
  it("null limit is no ceiling; 0 is no credit", () => {
    assert.equal(exceedsCreditLimit(1e6, null, 100), false);
    assert.equal(exceedsCreditLimit(0, 0, 90), true);
  });
  it("lands exactly on the limit is allowed", () => {
    assert.equal(exceedsCreditLimit(230, 500, 270), false);
    assert.equal(exceedsCreditLimit(230.01, 500, 270), true);
    assert.equal(exceedsCreditLimit(0.1 + 0.2, 0.9, 0.6), false);
  });
  it("a fully paid sale (no debt) is never blocked", () => {
    assert.equal(exceedsCreditLimit(900, 100, 0), false);
  });
});

describe("pos sales: lines and dates", () => {
  it("merges duplicate lines", () => {
    assert.deepEqual(
      mergeLines([
        { product_id: "a", quantity: 2 },
        { product_id: "b", quantity: 1 },
        { product_id: "a", quantity: 0.5 },
      ]),
      [
        { product_id: "a", quantity: 2.5 },
        { product_id: "b", quantity: 1 },
      ]
    );
  });
  it("parses real calendar days only", () => {
    assert.ok(parseDueDateInput("2026-12-31"));
    assert.equal(parseDueDateInput("2026-02-30"), null);
    assert.equal(parseDueDateInput("31/12/2026"), null);
  });
  it("rejects a due date in the past, accepts today", () => {
    const now = new Date("2026-11-29T15:00:00Z");
    assert.equal(validateDueDate("2026-11-28", now).ok, false);
    assert.equal(validateDueDate("2026-11-29", now).ok, true);
    assert.equal(validateDueDate("nope", now).ok, false);
  });
});

describe("pos sales: SQL error codes", () => {
  it("parses POS|code|message", () => {
    assert.deepEqual(parsePosDbError("POS|insufficient_stock|Not enough stock for Oil. Available: 0, requested: 1."), {
      code: "insufficient_stock",
      message: "Not enough stock for Oil. Available: 0, requested: 1.",
    });
    assert.deepEqual(parsePosDbError("POS|already_cancelled|This sale is already cancelled."), { code: "already_cancelled", message: "This sale is already cancelled." });
    assert.equal(parsePosDbError("duplicate key"), null);
  });
});

describe("pos sales: packs", () => {
  const items = [
    { product_id: "milk", quantity: 2, free_qty: 1 },
    { product_id: "bread", quantity: 1, free_qty: 0 },
  ];
  it("max sellable is the tightest content product (qty + free units)", () => {
    assert.equal(maxSellablePacks(items, new Map([["milk", 10], ["bread", 50]])), 3);
    assert.equal(maxSellablePacks(items, new Map([["milk", 30], ["bread", 2]])), 2);
    assert.equal(maxSellablePacks(items, new Map([["milk", 2], ["bread", 5]])), 0);
  });
  it("a missing product or reserved loose units lower the count", () => {
    assert.equal(maxSellablePacks(items, new Map([["milk", 9]])), 0);
    assert.equal(maxSellablePacks(items, new Map([["milk", 9], ["bread", 9]]), new Map([["milk", 3]])), 2);
  });
  it("an empty pack sells nothing", () => assert.equal(maxSellablePacks([], new Map()), 0));
  it("maps priced packs to the SQL shape", () => {
    const out = toSqlPacks([
      {
        id: "p1", store_id: "s", name: "Pack", description: null, image: null, discount_percent: 0, free_delivery: false,
        item_count: 2, original_price: 220, price: 220, savings: 0,
        items: [{ product_id: "milk", name: "Milk", image: null, unit: null, unit_price: 100, quantity: 2, free_qty: 1 }],
      },
    ]);
    assert.deepEqual(out, [{ pack_id: "p1", name: "Pack", price: 220, items: [{ product_id: "milk", name: "Milk", quantity: 2, free_qty: 1 }] }]);
  });
});

// pos_sales has TWO foreign keys to pos_staff (staff_id, cancelled_by_staff_id since the
// cancel-sale migration): an un-hinted `pos_staff(...)` embed is ambiguous (PostgREST PGRST201)
// and broke every sale on 2026-12-01. Every embed from pos_sales must name its column.
import { readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));

describe("pos_sales -> pos_staff embeds", () => {
  it("always name the foreign key column", () => {
    const files: string[] = [];
    const walk = (d: string) => {
      for (const f of readdirSync(d)) {
        const p = join(d, f);
        if (statSync(p).isDirectory()) walk(p);
        else if (p.endsWith(".ts") && !p.endsWith(".test.ts")) files.push(p);
      }
    };
    walk(join(HERE, "..", "routes", "pos"));
    walk(HERE);
    const offenders = files.filter((f) => !f.endsWith("pos-auth.ts") && /pos_staff\(/.test(readFileSync(f, "utf8")));
    assert.deepEqual(offenders, []);
  });
});
