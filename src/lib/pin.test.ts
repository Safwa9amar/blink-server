import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { describe, it } from "node:test";
import {
  afterFailure,
  failureAfterReservation,
  parseReservation,
  hashPin,
  isLegacyPinHash,
  lockRemainingSeconds,
  PIN_LOCK_MS,
  PIN_MAX_ATTEMPTS,
  PIN_BUSY_RETRY_SECONDS,
  PIN_UNAVAILABLE_RETRY_SECONDS,
  pinFailureBody,
  isPinResetVerified,
  PIN_RESET_WINDOW_MS,
  verifyPin,
} from "./pin";

const sha256 = (pin: string) => createHash("sha256").update(pin).digest("hex");

describe("PIN hashing", () => {
  it("hashes as scrypt$salt$hash, salted per call", async () => {
    const a = await hashPin("1234");
    const b = await hashPin("1234");
    assert.match(a, /^scrypt\$[0-9a-f]{32}\$[0-9a-f]{64}$/);
    assert.notEqual(a, b);
  });

  it("verifies the right PIN and refuses a wrong one", async () => {
    const hash = await hashPin("4821");
    assert.equal(await verifyPin("4821", hash), true);
    assert.equal(await verifyPin("4822", hash), false);
    assert.equal(await verifyPin("", hash), false);
  });

  it("still verifies a legacy SHA-256 hash, and flags it for rehash", async () => {
    const legacy = sha256("1234");
    assert.equal(isLegacyPinHash(legacy), true);
    assert.equal(await verifyPin("1234", legacy), true);
    assert.equal(await verifyPin("4321", legacy), false);
    assert.equal(isLegacyPinHash(await hashPin("1234")), false);
  });

  it("rejects malformed stored hashes", async () => {
    assert.equal(await verifyPin("1234", "scrypt$"), false);
    assert.equal(await verifyPin("1234", "scrypt$zz$zz"), false);
  });
});

describe("PIN lockout", () => {
  const NOW = new Date("2026-10-16T12:00:00Z");

  it("counts failures without locking before the 5th", () => {
    for (let failed = 0; failed < PIN_MAX_ATTEMPTS - 1; failed++) {
      assert.deepEqual(afterFailure(failed, NOW), {
        pin_failed_attempts: failed + 1,
        pin_locked_until: null,
        locked: false,
      });
    }
  });

  it("locks for 15 minutes on the 5th failure and restarts the count", () => {
    const r = afterFailure(PIN_MAX_ATTEMPTS - 1, NOW);
    assert.equal(r.locked, true);
    assert.equal(r.pin_failed_attempts, 0);
    assert.equal(r.pin_locked_until, new Date(NOW.getTime() + PIN_LOCK_MS).toISOString());
    assert.equal(PIN_LOCK_MS, 15 * 60 * 1000);
  });

  it("reports the seconds left on a lock", () => {
    const until = new Date(NOW.getTime() + 90_000).toISOString();
    assert.equal(lockRemainingSeconds(until, NOW), 90);
    assert.equal(lockRemainingSeconds(until, new Date(NOW.getTime() + 89_500)), 1);
  });

  it("is unlocked once the time has passed, or when never locked", () => {
    const until = new Date(NOW.getTime() + 90_000).toISOString();
    assert.equal(lockRemainingSeconds(until, new Date(NOW.getTime() + 90_000)), 0);
    assert.equal(lockRemainingSeconds(until, new Date(NOW.getTime() + 120_000)), 0);
    assert.equal(lockRemainingSeconds(null, NOW), 0);
    assert.equal(lockRemainingSeconds(undefined, NOW), 0);
  });
});

describe("pinFailureBody", () => {
  it("answers a wrong PIN with a codeless 403 (apps treat it as a wrong PIN)", () => {
    assert.deepEqual(pinFailureBody({ ok: false, reason: "invalid", attempts_left: 3 }), {
      status: 403,
      body: { error: "Invalid PIN", attempts_left: 3 },
    });
  });

  it("answers a lock with 403 pin_locked and retry_after", () => {
    const f = pinFailureBody({ ok: false, reason: "locked", retry_after: 600 });
    assert.equal(f.status, 403);
    assert.deepEqual(f.body, { error: "PIN locked, try again later", code: "pin_locked", retry_after: 600 });
  });

  it("answers a missing PIN with 400", () => {
    assert.deepEqual(pinFailureBody({ ok: false, reason: "not_set" }), {
      status: 400,
      body: { error: "PIN not set up" },
    });
  });
});

describe("PIN reset verification window", () => {
  const now = new Date("2026-12-08T10:00:00Z");

  it("is valid until the stored time", () => {
    assert.equal(isPinResetVerified(new Date(now.getTime() + 1000).toISOString(), now), true);
    assert.equal(isPinResetVerified(new Date(now.getTime() - 1000).toISOString(), now), false);
  });

  it("is not valid when nothing was verified", () => {
    assert.equal(isPinResetVerified(null, now), false);
    assert.equal(isPinResetVerified(undefined, now), false);
  });

  it("lasts ten minutes", () => {
    assert.equal(PIN_RESET_WINDOW_MS, 600_000);
  });
});

describe("PIN attempt reservation", () => {
  it("parses reserve rows (array or single) and rejects junk", () => {
    assert.deepEqual(parseReservation([{ status: "reserved", attempts: 3, retry_after: 0 }]), { kind: "reserved", attempts: 3 });
    assert.deepEqual(parseReservation({ status: "locked", attempts: 0, retry_after: 900 }), { kind: "locked", retry_after: 900 });
    assert.deepEqual(parseReservation([{ status: "none" }]), { kind: "none" });
    assert.deepEqual(parseReservation([{ status: "busy", attempts: 0, retry_after: 0 }]), { kind: "busy" });
    assert.equal(parseReservation([]), null);
    assert.equal(parseReservation(null), null);
    assert.equal(parseReservation([{ status: "weird" }]), null);
  });

  it("a locked row always carries a positive retry_after", () => {
    assert.deepEqual(parseReservation([{ status: "locked", retry_after: 0 }]), { kind: "locked", retry_after: 1 });
  });

  it("reports attempts left for wrong PINs, and defers to the lock write on the last one", () => {
    assert.deepEqual(failureAfterReservation(1), { ok: false, reason: "invalid", attempts_left: PIN_MAX_ATTEMPTS - 1 });
    assert.deepEqual(failureAfterReservation(PIN_MAX_ATTEMPTS - 1), { ok: false, reason: "invalid", attempts_left: 1 });
    assert.equal(failureAfterReservation(PIN_MAX_ATTEMPTS), null);
  });
});

describe("PIN busy / unavailable retries", () => {
  it("are short retries, far below the 15 minute lock", () => {
    assert.equal(PIN_BUSY_RETRY_SECONDS, 2);
    assert.equal(PIN_UNAVAILABLE_RETRY_SECONDS, 5);
    assert.ok(PIN_UNAVAILABLE_RETRY_SECONDS * 1000 < PIN_LOCK_MS);
  });
});
