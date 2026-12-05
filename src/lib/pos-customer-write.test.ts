import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { phoneKeyOf } from "./pos-customer-write";

describe("phoneKeyOf", () => {
  it("is the last 9 digits, however the phone is written", () => {
    assert.equal(phoneKeyOf("0550 12 34 56"), "550123456");
    assert.equal(phoneKeyOf("+213 550 12 34 56"), "550123456");
    assert.equal(phoneKeyOf("123"), "123");
  });
  it("is null for nothing", () => {
    assert.equal(phoneKeyOf(null), null);
    assert.equal(phoneKeyOf("abc"), null);
  });
});
