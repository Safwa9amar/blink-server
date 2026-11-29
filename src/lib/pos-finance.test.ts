import assert from "node:assert/strict";
import { test } from "node:test";
import { canonicalPersonName, cleanPersonName, mergePersonTotals, personKey } from "./pos-finance";

test("personKey ignores case and spacing", () => {
  assert.equal(personKey("  hamza   s "), personKey("Hamza S"));
  assert.equal(cleanPersonName("  a   b "), "a b");
});

test("mergePersonTotals merges spellings across sources and skips blanks", () => {
  const out = mergePersonTotals([
    { source: "income", person_name: "Hamza", total: 100.1 },
    { source: "expense", person_name: "hamza ", total: 20.2 },
    { source: "expense", person_name: "Ali", total: 5 },
    { source: "income", person_name: "  ", total: 9 },
    { source: "income", person_name: null, total: 9 },
  ]);
  assert.deepEqual(out, [
    { name: "Ali", put_in: 0, taken_out: 5 },
    { name: "Hamza", put_in: 100.1, taken_out: 20.2 },
  ]);
});

test("canonicalPersonName reuses a known spelling", () => {
  const known = [{ name: "Hamza", put_in: 1, taken_out: 0 }];
  assert.equal(canonicalPersonName(known, " hamza "), "Hamza");
  assert.equal(canonicalPersonName(known, "New  Guy"), "New Guy");
});
