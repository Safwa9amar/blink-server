import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { hasAtMostDecimals, itemsSoldCount, lineTotal, validateLineQuantity } from "./sold-by";

describe("hasAtMostDecimals", () => {
  it("allows up to 3 decimals, tolerating float noise", () => {
    assert.ok(hasAtMostDecimals(2));
    assert.ok(hasAtMostDecimals(1.5));
    assert.ok(hasAtMostDecimals(0.125));
    assert.ok(hasAtMostDecimals(0.1 + 0.2));
    assert.ok(!hasAtMostDecimals(0.1234));
    assert.ok(!hasAtMostDecimals(Number.NaN));
  });
});

describe("validateLineQuantity", () => {
  it("takes whole pieces only for a unit product (also when sold_by is unknown)", () => {
    assert.equal(validateLineQuantity("unit", 3), null);
    assert.equal(validateLineQuantity(undefined, 1), null);
    assert.match(validateLineQuantity("unit", 1.5) ?? "", /whole number/);
  });
  it("takes decimal kg from 0.05 for a weight product", () => {
    assert.equal(validateLineQuantity("weight", 1.5), null);
    assert.equal(validateLineQuantity("weight", 0.05), null);
    assert.equal(validateLineQuantity("weight", 2), null);
    assert.match(validateLineQuantity("weight", 0.04) ?? "", /at least 0.05/);
  });
  it("refuses non-positive quantities and more than 3 decimals", () => {
    for (const soldBy of ["unit", "weight"]) {
      assert.ok(validateLineQuantity(soldBy, 0));
      assert.ok(validateLineQuantity(soldBy, -1));
      assert.ok(validateLineQuantity(soldBy, 1.2345));
    }
  });
});

describe("lineTotal", () => {
  it("rounds each line to cents", () => {
    assert.equal(lineTotal(33.33, 1.5), 50);
    assert.equal(lineTotal(199.99, 0.333), 66.6);
    assert.equal(lineTotal(25, 2), 50);
  });
});

describe("itemsSoldCount", () => {
  it("counts units, 1 per weight line, and packs as integers", () => {
    assert.equal(
      itemsSoldCount([
        { quantity: 3 },
        { quantity: 1.5, sold_by: "weight" },
        { quantity: 2, sold_by: "unit" },
        { quantity: 2 }, // pack line: 2 packs
      ]),
      7
    );
    assert.equal(Number.isInteger(itemsSoldCount([{ quantity: 0.35, sold_by: "weight" }])), true);
    assert.equal(itemsSoldCount(null), 0);
  });
});
