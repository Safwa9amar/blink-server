import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  decideAddByPhone,
  inviteUrl,
  newInviteCode,
  searchTerms,
  toCustomerEntry,
  validPhone,
} from "./store-customers";

const row = {
  id: "r1",
  user_id: "u1",
  phone_key: null,
  status: "member" as const,
  source: "phone" as const,
  created_at: "c",
  updated_at: "u",
};

describe("toCustomerEntry", () => {
  it("uses the user's name, avatar and masked phone", () => {
    const e = toCustomerEntry(
      row,
      { first_name: "Ali", last_name: "B", phone_number: "0550123412", profile_picture: "p.png" },
      3
    );
    assert.deepEqual(e, {
      id: "r1", user_id: "u1", name: "Ali B", avatar: "p.png", phone_masked: "0550 •• •• 12",
      status: "member", source: "phone", orders_count: 3, on_blink: true, created_at: "c", updated_at: "u",
    });
  });
  it("falls back to the stored phone key without a user", () => {
    const e = toCustomerEntry({ ...row, user_id: null, phone_key: "550123412" }, undefined, 0);
    assert.equal(e.name, null);
    assert.equal(e.avatar, null);
    assert.equal(e.on_blink, false);
    assert.equal(e.phone_masked, "5501 •• •• 12");
  });
});

describe("decideAddByPhone", () => {
  it("inserts when nothing exists", () => assert.deepEqual(decideAddByPhone(null), { kind: "insert" }));
  it("refuses a member", () =>
    assert.deepEqual(decideAddByPhone({ id: "x", status: "member" }), { kind: "already_member" }));
  for (const s of ["pending", "declined", "blocked"] as const) {
    it(`promotes ${s}`, () => assert.deepEqual(decideAddByPhone({ id: "x", status: s }), { kind: "update", id: "x" }));
  }
});

describe("searchTerms / validPhone / invite", () => {
  it("splits text and digits", () => {
    assert.deepEqual(searchTerms("  Ali "), { text: "Ali", digits: "" });
    assert.deepEqual(searchTerms("0550 12"), { text: "0550 12", digits: "055012" });
    assert.equal(searchTerms(undefined), null);
    assert.equal(searchTerms("  "), null);
  });
  it("validPhone needs 9 digits", () => {
    assert.equal(validPhone("0550 12 34 12"), true);
    assert.equal(validPhone("12345"), false);
  });
  it("invite code and url", () => {
    assert.match(newInviteCode(), /^[A-Za-z0-9_-]{12}$/);
    assert.notEqual(newInviteCode(), newInviteCode());
    assert.equal(inviteUrl("abc"), "blink://customer/marketplace/store-invite/abc");
  });
});
