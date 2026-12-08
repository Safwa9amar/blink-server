import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  checkSend,
  checkVerifyAttempt,
  phoneConfirmedFor,
  type PinResetState,
} from "./pin-reset";

const t0 = new Date("2026-12-08T10:00:00Z");
const at = (s: number) => new Date(t0.getTime() + s * 1000);
const fresh: PinResetState = { failed: 0, lockedUntil: null, lastSentAt: null, sendWindowStart: null, sendCount: 0 };

describe("pin reset verify attempts", () => {
  it("locks for 15 minutes on the 5th attempt and refuses while locked", () => {
    let s = { ...fresh };
    for (let i = 1; i <= 5; i++) {
      const r = checkVerifyAttempt(s, t0);
      assert.equal(r.ok, true);
      if (r.ok) s = { ...s, failed: r.next.failed, lockedUntil: r.next.lockedUntil };
    }
    assert.equal(s.failed, 5);
    assert.ok(s.lockedUntil);
    const refused = checkVerifyAttempt(s, at(60));
    assert.deepEqual(refused, { ok: false, code: "pin_reset_locked", retry_after: 15 * 60 - 60 });
  });
  it("starts a fresh count once the lock has run out", () => {
    const s = { ...fresh, failed: 5, lockedUntil: at(-1).toISOString() };
    const r = checkVerifyAttempt(s, t0);
    assert.ok(r.ok && r.next.failed === 1 && r.next.lockedUntil === null);
  });
});

describe("pin reset sends", () => {
  it("enforces a 60 s cooldown", () => {
    const first = checkSend(fresh, t0);
    assert.ok(first.ok);
    const s = first.ok ? first.next : fresh;
    assert.deepEqual(checkSend(s, at(30)), { ok: false, code: "pin_reset_rate_limited", retry_after: 30 });
    assert.ok(checkSend(s, at(61)).ok);
  });
  it("caps at 5 per hour, then frees up", () => {
    let s = { ...fresh };
    for (let i = 0; i < 5; i++) {
      const r = checkSend(s, at(i * 61));
      assert.ok(r.ok, `send ${i + 1}`);
      if (r.ok) s = r.next;
    }
    const sixth = checkSend(s, at(6 * 61));
    assert.ok(!sixth.ok && sixth.code === "pin_reset_rate_limited");
    assert.ok(checkSend(s, at(3601)).ok);
  });
  it("a new send restarts the attempt counter, but not while locked", () => {
    const r = checkSend({ ...fresh, failed: 3 }, t0);
    assert.ok(r.ok && r.next.failed === 0);
    const locked = checkSend({ ...fresh, failed: 5, lockedUntil: at(600).toISOString() }, t0);
    assert.ok(!locked.ok && locked.code === "pin_reset_locked" && locked.retry_after === 600);
  });
});

describe("phoneConfirmedFor", () => {
  it("needs a confirmed auth phone equal to the profile number", () => {
    assert.equal(phoneConfirmedFor({ phone: "213555123456", phone_confirmed_at: "2026-01-01" }, "+213555123456"), true);
    assert.equal(phoneConfirmedFor({ phone: "213555123456", phone_confirmed_at: null }, "+213555123456"), false);
    assert.equal(phoneConfirmedFor({ phone: "", phone_confirmed_at: null }, "+213555123456"), false);
    assert.equal(phoneConfirmedFor({ phone: "213555000000", phone_confirmed_at: "x" }, "+213555123456"), false);
  });
});
