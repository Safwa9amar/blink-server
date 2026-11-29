import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { normalizeSearch } from "./search-normalize";

// SHARED CASES: mirror this array verbatim in safwanPos/src/lib/search-normalize.test.ts.
// Each entry is [input, expected].
export const NORMALIZE_CASES: Array<[string, string]> = [
  ["", ""],
  ["   ", ""],
  ["Café", "cafe"],
  ["CRÈME BRÛLÉE", "creme brulee"],
  ["Façade Œuvre", "facade œuvre"],
  ["  Hello   World  ", "hello world"],
  ["a\t\nb", "a b"],
  ["Ñandú", "nandu"],
  ["أحمد", "احمد"],
  ["إبراهيم", "ابراهيم"],
  ["آمنة", "امنه"],
  ["ٱلله", "الله"],
  ["مدرسة", "مدرسه"],
  ["مصطفى", "مصطفي"],
  ["مؤمن", "مومن"],
  ["شيئ", "شيي"],
  ["مُحَمَّد", "محمد"],
  ["كتـــاب", "كتاب"],
  ["٠٥٥٥١٢٣٤٥٦", "0555123456"],
  ["۰۵۵۵۱۲۳۴۵۶", "0555123456"],
  ["٠٧٧ ١٢٣", "077 123"],
  ["Prix: ٢٥٠ DA", "prix: 250 da"],
  ["+213 555 12 34 56", "+213 555 12 34 56"],
  ["#A1B2C3", "#a1b2c3"],
];

describe("normalizeSearch", () => {
  for (const [input, expected] of NORMALIZE_CASES) {
    it(`${JSON.stringify(input)} -> ${JSON.stringify(expected)}`, () => {
      assert.equal(normalizeSearch(input), expected);
    });
  }
  it("is idempotent", () => {
    for (const [, expected] of NORMALIZE_CASES) assert.equal(normalizeSearch(expected), expected);
  });
  it("handles null/undefined", () => {
    assert.equal(normalizeSearch(null), "");
    assert.equal(normalizeSearch(undefined), "");
  });
});
