import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { DEFAULT_REFERRAL_SETTINGS, isMissingRelation, resolveReferralSettings } from "./referral-settings";

describe("resolveReferralSettings", () => {
  it("falls back to 500/500/1000/enabled without a row", () => {
    assert.deepEqual(resolveReferralSettings(null), { reward_amount: 500, discount_amount: 500, min_order: 1000, enabled: true });
  });
  it("reads numeric strings from PostgREST", () => {
    assert.deepEqual(
      resolveReferralSettings({ reward_amount: "750.00", discount_amount: "0.00", min_order: "1500.00", enabled: false }),
      { reward_amount: 750, discount_amount: 0, min_order: 1500, enabled: false }
    );
  });
  it("uses the default for junk values", () => {
    const s = resolveReferralSettings({ reward_amount: -3, discount_amount: "x", min_order: null, enabled: "yes" });
    assert.deepEqual(s, DEFAULT_REFERRAL_SETTINGS);
  });
});

describe("isMissingRelation", () => {
  it("recognises a table that isn't there yet", () => {
    assert.ok(isMissingRelation({ code: "42P01" }));
    assert.ok(isMissingRelation({ code: "PGRST205", message: "Could not find the table" }));
    assert.ok(isMissingRelation({ message: 'relation "referral_settings" does not exist' }));
  });
  it("ignores other errors", () => {
    assert.ok(!isMissingRelation({ code: "23505", message: "duplicate key" }));
    assert.ok(!isMissingRelation(null));
  });
});
