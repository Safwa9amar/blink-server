import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { isUsageMissing, keepRecent, resolveRange, toUsageReport, USAGE_KEY_RE } from "./pos-usage";
import { posUsageBody } from "../validators/pos-usage";

const ev = (day: string, key = "sale.cash") => ({ kind: "feature" as const, key, day, count: 1 });

describe("pos usage", () => {
  it("validates the body", () => {
    assert.ok(posUsageBody.safeParse({ events: [ev("2026-12-18", "/suppliers/[id]")] }).success);
    assert.ok(!posUsageBody.safeParse({ events: [ev("2026-12-18", "Sale Cash")] }).success);
    assert.ok(!posUsageBody.safeParse({ events: [{ ...ev("2026-12-18"), count: 0 }] }).success);
    assert.ok(!posUsageBody.safeParse({ events: [{ ...ev("2026-12-18"), count: 10001 }] }).success);
    assert.ok(!posUsageBody.safeParse({ events: [{ ...ev("18-12-2026") }] }).success);
    assert.ok(!posUsageBody.safeParse({ events: [{ ...ev("2026-12-18"), kind: "x" }] }).success);
    assert.ok(!posUsageBody.safeParse({ events: Array.from({ length: 501 }, () => ev("2026-12-18")) }).success);
    assert.ok(!USAGE_KEY_RE.test("a".repeat(81)));
  });
  it("drops days that are too old or in the future", () => {
    const now = Date.parse("2026-12-18T12:00:00Z");
    const kept = keepRecent([ev("2026-12-11"), ev("2026-12-10"), ev("2026-12-19"), ev("2026-12-20"), ev("2026-12-18")], now).map((e) => e.day);
    assert.deepEqual(kept, ["2026-12-11", "2026-12-19", "2026-12-18"]);
  });
  it("recognises a missing table or function", () => {
    assert.ok(isUsageMissing({ code: "42P01", message: "x" }));
    assert.ok(isUsageMissing({ code: "PGRST202", message: "Could not find the function" }));
    assert.ok(!isUsageMissing({ code: "23505", message: "dup" }));
  });
  it("resolves the range", () => {
    assert.deepEqual(resolveRange(undefined, undefined, "2026-12-18"), { from: "2026-11-19", to: "2026-12-18" });
    assert.deepEqual(resolveRange("2026-12-10", "2026-12-01", "2026-12-18"), { from: "2026-12-01", to: "2026-12-10" });
    assert.equal(resolveRange("2020-01-01", "2026-12-18", "2026-12-18")!.from, "2025-12-18");
    assert.equal(resolveRange("nope", undefined, "2026-12-18"), null);
  });
  it("maps the report defensively", () => {
    const empty = toUsageReport(null, { from: "a", to: "b" });
    assert.equal(empty.totals.page_views, 0);
    assert.deepEqual(empty.pages, []);
    const r = toUsageReport({ totals: { page_views: "5" }, pages: [{ key: "/", count: 3, stores: 1 }], stores: [{ store_id: "s", name: "N", page_views: 1, feature_uses: 2, last_day: "2026-12-18" }], operations: [{ kind: "sale.create", count: 9, stores: 2 }] }, { from: "a", to: "b" });
    assert.equal(r.totals.page_views, 5);
    assert.equal(r.pages[0].count, 3);
    assert.equal(r.stores[0].last_day, "2026-12-18");
    assert.equal(r.operations[0].kind, "sale.create");
  });
});
