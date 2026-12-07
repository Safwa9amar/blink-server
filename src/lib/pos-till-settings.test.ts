import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { posSettingsBody } from "../validators/pos-settings";
import { tillFields } from "./pos-till-settings";

const U = "a0000000-0000-4000-8000-000000000001";

describe("pos till settings", () => {
  it("returns only valid till keys and ignores the rest of the jsonb", () => {
    const out = tillFields({ invoice_title: "x", offline_warn_h: 5, vat_mode: "included", vat_rate: 19, scale_prefixes: "20,21", till_favorites: [U], scale_value: "bogus", till_max_discount_percent: 10.5 });
    assert.deepEqual(out, { vat_mode: "included", vat_rate: 19, scale_prefixes: "20,21", till_favorites: [U] });
    assert.deepEqual(tillFields(null), {});
    assert.deepEqual(tillFields([]), {});
  });
  it("till_require_session is a boolean key, returned and accepted", () => {
    assert.deepEqual(tillFields({ till_require_session: true }), { till_require_session: true });
    assert.deepEqual(tillFields({ till_require_session: "yes" }), {});
    assert.ok(posSettingsBody.safeParse({ till_require_session: false }).success);
    assert.ok(!posSettingsBody.safeParse({ till_require_session: "yes" }).success);
  });
  it("the PUT body accepts the new keys with their limits", () => {
    const ok = { vat_mode: "included", vat_rate: 19.25, till_price_edit: "everyone", till_max_discount_percent: 0, scale_enabled: true, scale_prefixes: "20,29", scale_value: "price", till_favorites: [U] };
    assert.ok(posSettingsBody.safeParse(ok).success);
    assert.ok(posSettingsBody.safeParse({}).success);
    assert.ok(posSettingsBody.safeParse({ address: "a" }).success);
    for (const bad of [{ vat_mode: "x" }, { vat_rate: 101 }, { vat_rate: 1.234 }, { vat_rate: -1 }, { till_price_edit: "all" }, { till_max_discount_percent: 1.5 }, { till_max_discount_percent: 101 }, { scale_prefixes: "19" }, { scale_prefixes: "20,3" }, { scale_prefixes: "30" }, { scale_value: "x" }, { till_favorites: ["nope"] }, { till_favorites: Array(41).fill(U) }, { scale_enabled: "yes" }]) {
      assert.ok(!posSettingsBody.safeParse(bad).success, JSON.stringify(bad));
    }
  });
});
