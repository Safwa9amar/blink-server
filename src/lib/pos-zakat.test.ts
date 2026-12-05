import assert from "node:assert/strict";
import { test } from "node:test";
import { addDays, computeZakat, daysBetween, defaultGoldPrice, hijriParts, nextHawl } from "./pos-zakat";

const base = { inventory_value: 0, cash: 0, wallet: 0, receivables: 0, other_assets: 0, debts: 0, gold_price: 27_000, calendar: "hijri" as const };

test("nisab is 85 g of gold (1447 AH: 2,295,000 DA)", () => {
  assert.equal(computeZakat(base).nisab, 2_295_000);
});

test("below the nisab nothing is due", () => {
  const r = computeZakat({ ...base, inventory_value: 2_000_000, cash: 200_000 });
  assert.equal(r.net_wealth, 2_200_000);
  assert.equal(r.meets_nisab, false);
  assert.equal(r.zakat_due, 0);
});

test("2.5 % of net wealth once it reaches the nisab", () => {
  const r = computeZakat({ ...base, inventory_value: 3_000_000, cash: 500_000, wallet: 100_000, receivables: 400_000, debts: 1_000_000 });
  assert.equal(r.zakatable_assets, 4_000_000);
  assert.equal(r.net_wealth, 3_000_000);
  assert.equal(r.meets_nisab, true);
  assert.equal(r.zakat_due, 75_000);
});

test("exactly the nisab is zakatable", () => {
  assert.equal(computeZakat({ ...base, cash: 2_295_000 }).zakat_due, 57_375);
});

test("a solar year uses 2.577 %", () => {
  assert.equal(computeZakat({ ...base, cash: 10_000_000, calendar: "gregorian" }).zakat_due, 257_700);
});

test("debts larger than assets floor at 0; negatives are ignored", () => {
  const r = computeZakat({ ...base, cash: 100, debts: 5_000, receivables: -300 });
  assert.equal(r.net_wealth, 0);
  assert.equal(r.zakat_due, 0);
});

test("no gold price → no nisab, nothing due", () => {
  assert.equal(computeZakat({ ...base, gold_price: 0, cash: 9_000_000 }).zakat_due, 0);
});

test("default gold price reads the env override", () => {
  assert.equal(defaultGoldPrice(undefined), 27_000);
  assert.equal(defaultGoldPrice("31000"), 31_000);
  assert.equal(defaultGoldPrice("abc"), 27_000);
});

test("date helpers", () => {
  assert.equal(addDays("2026-02-27", 2), "2026-03-01");
  assert.equal(daysBetween("2026-12-05", "2027-01-04"), 30);
});

test("gregorian hawl is the same day next year", () => {
  assert.equal(nextHawl("2026-03-20", "gregorian"), "2027-03-20");
  assert.equal(nextHawl("2028-02-29", "gregorian"), "2029-02-28");
});

test("hijri hawl lands on the same Hijri day, 354–355 days later", () => {
  const d = "2026-06-16";
  const n = nextHawl(d, "hijri");
  const gap = daysBetween(d, n);
  assert.ok(gap === 354 || gap === 355, `gap ${gap}`);
  const a = hijriParts(d);
  const b = hijriParts(n);
  if (a && b) {
    assert.equal(b.y, a.y + 1);
    assert.equal(b.m, a.m);
    assert.ok(b.d === a.d || b.d === 29);
  }
});
