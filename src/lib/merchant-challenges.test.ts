import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { countProgress, inWindow, isStoreCancellation, type OrderFact } from "./merchant-challenges";

const c = { starts_at: "2026-12-01T00:00:00Z", ends_at: "2026-12-10T00:00:00Z", hour_from: null, hour_to: null };
const o = (status: string, created_at: string, canceled_by: string | null = null): OrderFact => ({ status, canceled_by, created_at });

describe("merchant challenge progress", () => {
  it("counts delivered orders inside the window, from the join date", () => {
    const orders = [
      o("delivered", "2026-12-02T10:00:00Z"),
      o("delivered", "2026-12-04T10:00:00Z"),
      o("delivered", "2026-12-11T10:00:00Z"), // after the end
    ];
    assert.deepEqual(countProgress(c, "2026-12-03T00:00:00Z", orders), { progress: 1, cancellations: 0 });
  });
  it("does not count the merchant's own orders", () => {
    const own = { ...o("delivered", "2026-12-05T10:00:00Z"), customer_id: "m1" };
    const other = { ...o("delivered", "2026-12-05T11:00:00Z"), customer_id: "c9" };
    const ownRejected = { ...o("merchant_rejected", "2026-12-05T12:00:00Z"), customer_id: "m1" };
    assert.deepEqual(countProgress(c, "2026-12-01T00:00:00Z", [own, other, ownRejected], "m1"), {
      progress: 1,
      cancellations: 0,
    });
  });
  it("counts store rejections and merchant cancellations, not customer ones", () => {
    const orders = [
      o("merchant_rejected", "2026-12-05T10:00:00Z"),
      o("canceled", "2026-12-05T11:00:00Z", "merchant"),
      o("canceled", "2026-12-05T12:00:00Z", "customer"),
    ];
    assert.equal(countProgress(c, "2026-12-01T00:00:00Z", orders).cancellations, 2);
    assert.equal(isStoreCancellation(o("canceled", "x", "rider")), false);
  });
  it("honours an hour window in Algeria local time", () => {
    const w = { ...c, hour_from: 18, hour_to: 22 };
    assert.equal(inWindow(w, "2026-12-05T17:30:00Z"), true); // 18:30 local
    assert.equal(inWindow(w, "2026-12-05T10:00:00Z"), false);
  });
});
