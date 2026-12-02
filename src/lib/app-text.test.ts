import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildCatalog,
  diffCatalog,
  entriesByLang,
  flattenLocale,
  isMissing,
  pendingChanges,
  placeholders,
  textProblem,
  type CatalogRow,
  type OverrideRow,
} from "./app-text";

const row = (key: string, texts: Partial<CatalogRow>): CatalogRow => ({
  key, removed_at: null, en: null, ar: null, fr: null, ch: null, ...texts,
});
const draft = (key: string, lang: OverrideRow["lang"], value: string, base = "base"): OverrideRow => ({
  key, lang, value, base_value: base, updated_at: "2026-12-02T10:00:00Z", updated_by: null,
});
const catalog = (...rows: CatalogRow[]) => new Map(rows.map((r) => [r.key, r]));

describe("placeholders", () => {
  it("reads names once, sorted, ignoring spaces and formats", () => {
    assert.deepEqual(placeholders("{{b}} of {{ a }} and {{b}}, {{n, number}}, {{- raw}}"), ["a", "b", "n", "raw"]);
  });
});

describe("textProblem", () => {
  const pay = row("pay", { en: "Pay {{amount}}", ar: "ادفع {{amount}}" });

  it("accepts the same placeholders in any order or wording", () => {
    assert.equal(textProblem(pay, "en", "Pay now: {{amount}}"), null);
  });
  it("names a missing and a renamed placeholder", () => {
    assert.deepEqual(textProblem(pay, "en", "Pay"), { code: "placeholders", missing: ["amount"], extra: [] });
    assert.deepEqual(textProblem(pay, "en", "Pay {{total}}"), { code: "placeholders", missing: ["amount"], extra: ["total"] });
  });
  it("refuses an unclosed placeholder", () => {
    assert.equal(textProblem(pay, "en", "Pay {{amount}} {{x")?.code, "placeholders");
    assert.equal(textProblem(row("a", { en: "Hi" }), "en", "Hi }}")?.code, "placeholders");
  });
  it("compares within one language, so an Arabic _one form may drop {{count}}", () => {
    const one = row("items_one", { en: "{{count}} item", ar: "عنصر واحد" });
    assert.equal(textProblem(one, "ar", "عنصر"), null);
    assert.equal(textProblem(one, "ar", "{{count}} عنصر")?.code, "placeholders");
  });
  it("refuses unknown, removed and language-less keys", () => {
    assert.equal(textProblem(undefined, "en", "x")?.code, "unknown_key");
    assert.equal(textProblem(row("a", { en: "x", removed_at: "2026-01-01" }), "en", "y")?.code, "removed_key");
    assert.equal(textProblem(row("a", { ar: "x" }), "en", "y")?.code, "no_built_in");
  });
  it("refuses blank, over-long and nested text", () => {
    const a = row("a", { en: "x" });
    assert.equal(textProblem(a, "en", "  \n")?.code, "blank");
    assert.equal(textProblem(a, "en", "x".repeat(2001))?.code, "too_long");
    assert.equal(textProblem(a, "en", "x $t(b)")?.code, "nesting");
  });
});

describe("pendingChanges", () => {
  const cat = catalog(row("a", { en: "A" }), row("b", { en: "B" }), row("gone", { en: "G", removed_at: "2026-01-01" }));

  it("lists edits against what users see now", () => {
    const c = pendingChanges(cat, [draft("a", "en", "A2", "A")], []);
    assert.deepEqual(c.map((x) => [x.key, x.before, x.after, x.reset]), [["a", "A", "A2", false]]);
  });
  it("skips drafts that are already live", () => {
    assert.deepEqual(pendingChanges(cat, [draft("a", "en", "A2")], [{ key: "a", lang: "en", value: "A2", base_value: "A" }]), []);
  });
  it("lists a live text whose draft was deleted as a reset", () => {
    const c = pendingChanges(cat, [], [{ key: "b", lang: "en", value: "B2", base_value: "B" }]);
    assert.deepEqual(c.map((x) => [x.key, x.before, x.after, x.reset]), [["b", "B2", "B", true]]);
  });
  it("leaves out keys the app no longer has", () => {
    assert.deepEqual(pendingChanges(cat, [draft("gone", "en", "X")], [{ key: "gone", lang: "en", value: "Y", base_value: "G" }]), []);
  });
  it("carries the problem of a draft the app has outgrown", () => {
    const c = pendingChanges(catalog(row("a", { en: "A {{n}}" })), [draft("a", "en", "A2")], []);
    assert.equal(c[0].problem?.code, "placeholders");
  });
});

describe("catalog", () => {
  it("flattens and merges the locale files", () => {
    const cat = buildCatalog({
      en: flattenLocale({ a: { b: "x" } }), ar: flattenLocale({ a: { b: "س", b_two: "ص" } }), fr: {}, ch: {},
    });
    assert.deepEqual(cat.get("a.b"), row("a.b", { en: "x", ar: "س" }));
    assert.deepEqual(cat.get("a.b_two"), row("a.b_two", { ar: "ص" }));
  });
  it("flags a missing language but not plural forms", () => {
    assert.equal(isMissing(row("a", { en: "x" })), true);
    assert.equal(isMissing(row("a_two", { ar: "x" })), false);
    assert.equal(isMissing(row("a", { en: "x", ar: "x", fr: "x", ch: "x" })), false);
  });
  it("diffs added, changed, removed and returned keys", () => {
    const d = diffCatalog(
      catalog(row("new", { en: "n" }), row("chg", { en: "2" }), row("back", { en: "b" }), row("same", { en: "s" })),
      catalog(row("chg", { en: "1" }), row("back", { en: "b", removed_at: "x" }), row("same", { en: "s" }), row("old", { en: "o" }))
    );
    assert.deepEqual([d.added, d.changed, d.removed, d.returned], [["new"], ["chg"], ["old"], ["back"]]);
  });
  it("guards against losing more than 10% of the keys", () => {
    const cur = new Map(Array.from({ length: 20 }, (_, i) => [`k${i}`, row(`k${i}`, { en: "x" })]));
    const drop = (n: number) => new Map([...cur].slice(n));
    assert.equal(diffCatalog(drop(2), cur).tooManyRemoved, false);
    assert.equal(diffCatalog(drop(3), cur).tooManyRemoved, true);
  });
});

describe("entriesByLang", () => {
  it("always has the four languages", () => {
    assert.deepEqual(entriesByLang([{ key: "a", lang: "ar", value: "س", base_value: "x" }]), { en: {}, ar: { a: "س" }, fr: {}, ch: {} });
  });
});
