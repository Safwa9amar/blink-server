import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { BURST_COUNT, computeReferralFlags, isBurst, nameKey, sharesAddress } from "./referral-flags";

const base = "2026-12-01T10:00:00.000Z";
const at = (min: number) => new Date(new Date(base).getTime() + min * 60_000).toISOString();

describe("nameKey", () => {
  it("ignores case, accents and order", () => {
    assert.equal(nameKey({ first_name: "Amine", last_name: "Bénali" }), nameKey({ first_name: "BENALI", last_name: "amine" }));
  });
  it("is empty for a single token", () => {
    assert.equal(nameKey({ first_name: "Amine", last_name: null }), "");
  });
});

describe("sharesAddress", () => {
  it("matches the same text", () => {
    assert.ok(sharesAddress([{ address: "12 Rue Didouche Mourad, Alger" }], [{ address: "12 rue didouche mourad alger" }]));
  });
  it("matches nearby coordinates", () => {
    assert.ok(sharesAddress([{ latitude: 36.75321, longitude: 3.04211 }], [{ latitude: 36.75324, longitude: 3.04214 }]));
  });
  it("does not match different places or empty lists", () => {
    assert.ok(!sharesAddress([{ address: "12 Rue Didouche Mourad" }], [{ address: "5 Boulevard Zighoud" }]));
    assert.ok(!sharesAddress([], [{ address: "12 Rue Didouche Mourad" }]));
  });
});

describe("isBurst", () => {
  it("flags a run of five within an hour", () => {
    const times = Array.from({ length: BURST_COUNT }, (_, i) => at(i * 10));
    assert.ok(times.every((t) => isBurst(t, times)));
  });
  it("does not flag a slow trickle or an outlier next to a burst", () => {
    const slow = Array.from({ length: BURST_COUNT }, (_, i) => at(i * 90));
    assert.ok(!isBurst(slow[0], slow));
    const burst = Array.from({ length: BURST_COUNT }, (_, i) => at(i));
    assert.ok(!isBurst(at(500), [...burst, at(500)]));
  });
});

describe("computeReferralFlags", () => {
  it("combines flags", () => {
    const flags = computeReferralFlags({
      createdAt: base,
      referrer: { first_name: "A", last_name: "B" },
      friend: { first_name: "B", last_name: "A" },
      referrerAddresses: [{ address: "same long address 1" }],
      friendAddresses: [{ address: "Same long address 1" }],
      referrerCreatedAts: [base],
    });
    assert.deepEqual(flags, ["same_address", "same_name"]);
  });
});
