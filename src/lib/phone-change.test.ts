import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { samePhone, withoutPhone } from "./phone-change";

describe("samePhone", () => {
  it("matches every spelling of the saved number", () => {
    for (const next of ["+213550000003", "0550000003", "+2130550000003"]) {
      assert.equal(samePhone("0550000003", next), true);
      assert.equal(samePhone("+213550000003", next), true);
    }
  });
  it("tells different numbers apart, and an empty one matches nothing", () => {
    assert.equal(samePhone("+213550000003", "+213550000004"), false);
    assert.equal(samePhone(null, "+213550000003"), false);
    assert.equal(samePhone("", "+213550000003"), false);
  });
});

const nameOnly: { first_name: string; phone_number?: string } = { first_name: "A" };

describe("withoutPhone", () => {
  it("drops the saved number and keeps the rest", () => {
    assert.deepEqual(withoutPhone({ first_name: "A", phone_number: "+213550000003" }, "0550000003"), {
      ok: true,
      body: { first_name: "A" },
    });
    assert.deepEqual(withoutPhone(nameOnly, null), { ok: true, body: { first_name: "A" } });
  });
  it("refuses a different number, and a first one", () => {
    assert.deepEqual(withoutPhone({ phone_number: "+213550000004" }, "0550000003"), { ok: false });
    assert.deepEqual(withoutPhone({ phone_number: "+213550000004" }, null), { ok: false });
  });
});
