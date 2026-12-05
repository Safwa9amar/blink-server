import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { correctOccurredAt } from "./pos-sync";
import { RESCUE_FORMAT, RESCUE_MAX_OPS, rescueDeviceNow, summarize } from "./pos-sync-rescue";

const SERVER = new Date("2026-12-12T12:00:00.000Z");

describe("rescueDeviceNow", () => {
  it("is the server time when the file carries no skew", () => {
    assert.equal(rescueDeviceNow(SERVER, null), SERVER.toISOString());
    assert.equal(rescueDeviceNow(SERVER, undefined), SERVER.toISOString());
  });
  it("makes correctOccurredAt apply the till's own measured skew, not the age of the file", () => {
    // The till's clock ran 3 days behind Blink's; the sale was made 2 h before the file was written.
    const skew = 3 * 24 * 3_600_000;
    const tillTime = "2026-12-09T08:00:00.000Z"; // what the till's clock said
    const corrected = correctOccurredAt(tillTime, rescueDeviceNow(SERVER, skew), SERVER);
    assert.equal(corrected, "2026-12-12T08:00:00.000Z");
  });
  it("leaves a small skew alone (same tolerance as the live path)", () => {
    const corrected = correctOccurredAt("2026-12-12T09:00:00.000Z", rescueDeviceNow(SERVER, 30_000), SERVER);
    assert.equal(corrected, "2026-12-12T09:00:00.000Z");
  });
  it("never puts a sale in the future", () => {
    const corrected = correctOccurredAt("2026-12-12T13:00:00.000Z", rescueDeviceNow(SERVER, null), SERVER);
    assert.equal(corrected, SERVER.toISOString());
  });
  it("ignores a skew that is not a number", () => {
    assert.equal(rescueDeviceNow(SERVER, Number.NaN), SERVER.toISOString());
  });
});

describe("summarize", () => {
  it("counts each answer once; a known operation counts as duplicate, whatever it was before", () => {
    const s = summarize([
      { op_id: "1", status: "applied", duplicate: false },
      { op_id: "2", status: "applied", duplicate: true },
      { op_id: "3", status: "review", duplicate: false },
      { op_id: "4", status: "rejected", duplicate: false },
      { op_id: "5", status: "retry", duplicate: false },
    ]);
    assert.deepEqual(s, { applied: 1, duplicate: 1, review: 1, rejected: 1, retry: 1 });
  });
});

describe("constants", () => {
  it("name the format the POS writes", () => {
    assert.equal(RESCUE_FORMAT, "blink-pos-rescue");
    assert.ok(RESCUE_MAX_OPS >= 200);
  });
});
