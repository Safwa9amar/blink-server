// PIN hashing, verification and lockout.
//
// New hashes are `scrypt$<salt hex>$<hash hex>`. Legacy accounts hold an
// unsalted SHA-256 hex digest: it still verifies, and checkPin rehashes it on
// the next successful check. 5 wrong PINs lock the PIN for 15 minutes.
import { createHash, randomBytes, scrypt, timingSafeEqual } from "crypto";
import { supabaseAdmin } from "./supabase";

const SCRYPT_PREFIX = "scrypt$";
const KEY_LEN = 32;
const SALT_LEN = 16;

export const PIN_MAX_ATTEMPTS = 5;
export const PIN_LOCK_MS = 15 * 60 * 1000;

function scryptKey(pin: string, salt: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) =>
    scrypt(pin, salt, KEY_LEN, (err, key) => (err ? reject(err) : resolve(key)))
  );
}

const equalHex = (a: string, b: string) => {
  const x = Buffer.from(a, "hex");
  const y = Buffer.from(b, "hex");
  return x.length > 0 && x.length === y.length && timingSafeEqual(x, y);
};

export async function hashPin(pin: string): Promise<string> {
  const salt = randomBytes(SALT_LEN);
  const key = await scryptKey(pin, salt);
  return `${SCRYPT_PREFIX}${salt.toString("hex")}$${key.toString("hex")}`;
}

/** A hash that predates scrypt (and should be upgraded on the next success). */
export const isLegacyPinHash = (hash: string) => !hash.startsWith(SCRYPT_PREFIX);

export async function verifyPin(pin: string, hash: string): Promise<boolean> {
  if (isLegacyPinHash(hash)) {
    return equalHex(createHash("sha256").update(pin).digest("hex"), hash);
  }
  const [, saltHex, keyHex] = hash.split("$");
  if (!saltHex || !keyHex) return false;
  const key = await scryptKey(pin, Buffer.from(saltHex, "hex"));
  return equalHex(key.toString("hex"), keyHex);
}

// ─── Lockout ─────────────────────────────────────────────────────────

/** Seconds left on a lock, or 0 when not locked. */
export function lockRemainingSeconds(lockedUntil: string | null | undefined, now: Date = new Date()) {
  if (!lockedUntil) return 0;
  const ms = Date.parse(lockedUntil) - now.getTime();
  return ms > 0 ? Math.ceil(ms / 1000) : 0;
}

/** Counter state after a wrong PIN: locks (and restarts the count) on the 5th. */
export function afterFailure(failed: number, now: Date = new Date()) {
  const next = failed + 1;
  if (next >= PIN_MAX_ATTEMPTS) {
    return {
      pin_failed_attempts: 0,
      pin_locked_until: new Date(now.getTime() + PIN_LOCK_MS).toISOString(),
      locked: true as const,
    };
  }
  return { pin_failed_attempts: next, pin_locked_until: null, locked: false as const };
}

export interface PinUser {
  id: string;
  pin_hash?: string | null;
}

export type PinResult =
  | { ok: true }
  | { ok: false; reason: "not_set" }
  | { ok: false; reason: "invalid"; attempts_left: number }
  | { ok: false; reason: "locked"; retry_after: number };

export type PinReservation =
  | { kind: "reserved"; attempts: number }
  | { kind: "locked"; retry_after: number }
  | { kind: "busy" }
  | { kind: "none" };

type ReserveRow = { status?: unknown; attempts?: unknown; retry_after?: unknown };

/** Parse the row returned by `pin_attempt_reserve`. Anything unexpected is null (caller fails closed). */
export function parseReservation(data: unknown): PinReservation | null {
  const row = (Array.isArray(data) ? data[0] : data) as ReserveRow | null | undefined;
  if (!row || typeof row !== "object") return null;
  if (row.status === "reserved") return { kind: "reserved", attempts: Number(row.attempts) };
  if (row.status === "locked") return { kind: "locked", retry_after: Math.max(1, Number(row.retry_after) || 0) };
  if (row.status === "busy") return { kind: "busy" };
  if (row.status === "none") return { kind: "none" };
  return null;
}

/** Result for a wrong PIN whose reservation used attempt number `attempts`. */
export function failureAfterReservation(attempts: number): PinResult | null {
  return attempts >= PIN_MAX_ATTEMPTS ? null : { ok: false, reason: "invalid", attempts_left: PIN_MAX_ATTEMPTS - attempts };
}

const LOCK_SECONDS = Math.ceil(PIN_LOCK_MS / 1000);
// Every attempt is reserved and still being verified: nothing was checked, retry in a moment.
export const PIN_BUSY_RETRY_SECONDS = 2;
// Fail closed when the counter RPC itself errors (e.g. migration missing): never accept. The
// shape is "locked" (the union has no other refusal) but the retry is short, and it is logged.
export const PIN_UNAVAILABLE_RETRY_SECONDS = 5;
const UNAVAILABLE: PinResult = { ok: false, reason: "locked", retry_after: PIN_UNAVAILABLE_RETRY_SECONDS };

/**
 * Check `pin` against the user's stored PIN, with lockout. The attempt is
 * reserved atomically in the database BEFORE the PIN is verified, so parallel
 * guesses cannot all see the same counter: at most PIN_MAX_ATTEMPTS guesses are
 * ever verified per lock window and the rest are answered `busy` (short retry,
 * unverified) or `locked`. Only a wrong guess writes the lock; a correct PIN
 * resets the counter.
 * A wrong PIN is a 403 for the caller, never 401 (the app's 401 backstop signs
 * the user out).
 */
export async function checkPin(user: PinUser, pin: string): Promise<PinResult> {
  const { data } = await supabaseAdmin.from("users").select("pin_hash").eq("id", user.id).maybeSingle();
  const hash = data?.pin_hash ?? user.pin_hash;
  if (!hash) return { ok: false, reason: "not_set" };

  const { data: rdata, error: rerr } = await supabaseAdmin.rpc("pin_attempt_reserve", {
    p_user: user.id,
    p_max: PIN_MAX_ATTEMPTS,
    p_lock_seconds: LOCK_SECONDS,
  });
  if (rerr) {
    console.error("[pin] ALERT attempt reservation failed, PIN checks are refusing everyone (is migration 20261215120000 applied?)", rerr.message);
    return UNAVAILABLE;
  }
  const res = parseReservation(rdata);
  if (!res) {
    console.error("[pin] ALERT unexpected reservation result, PIN checks are refusing everyone", JSON.stringify(rdata));
    return UNAVAILABLE;
  }
  if (res.kind === "none") return { ok: false, reason: "not_set" };
  if (res.kind === "busy") return { ok: false, reason: "locked", retry_after: PIN_BUSY_RETRY_SECONDS };
  if (res.kind === "locked") return { ok: false, reason: "locked", retry_after: res.retry_after };

  if (await verifyPin(pin, hash)) {
    const { error } = await supabaseAdmin.rpc("pin_attempt_reset", { p_user: user.id });
    if (error) console.error("[pin] counter reset failed", error.message);
    if (isLegacyPinHash(hash)) {
      const { error: e2 } = await supabaseAdmin
        .from("users")
        .update({ pin_hash: await hashPin(pin) })
        .eq("id", user.id);
      if (e2) console.error("[pin] rehash update failed", e2.message);
    }
    return { ok: true };
  }

  const left = failureAfterReservation(res.attempts);
  if (left) return left;
  // The last attempt was wrong: write the lock.
  const { data: fdata, error: ferr } = await supabaseAdmin.rpc("pin_attempt_fail", {
    p_user: user.id,
    p_max: PIN_MAX_ATTEMPTS,
    p_lock_seconds: LOCK_SECONDS,
  });
  if (ferr) console.error("[pin] lock write failed (next attempt will lock)", ferr.message);
  const frow = (Array.isArray(fdata) ? fdata[0] : fdata) as { status?: string; retry_after?: number } | undefined;
  const retry = frow?.status === "locked" && Number(frow.retry_after) > 0 ? Number(frow.retry_after) : LOCK_SECONDS;
  return { ok: false, reason: "locked", retry_after: retry };
}

/** A first PIN starts with a clean counter. Replacing a PIN (forgot PIN) leaves an active lockout alone. */
export const PIN_UNLOCKED = { pin_failed_attempts: 0, pin_locked_until: null } as const;

// ─── Forgot PIN ──────────────────────────────────────────────────────

/** How long a fresh SMS verification lets the account replace its PIN (single use). */
export const PIN_RESET_WINDOW_MS = 10 * 60 * 1000;

/** True while the SMS verification behind a PIN replacement is still valid. */
export function isPinResetVerified(until: string | null | undefined, now: Date = new Date()): boolean {
  if (!until) return false;
  return Date.parse(until) > now.getTime();
}

/**
 * The 403 / 400 body for a failed check. A wrong PIN is 403, not 401: the app's
 * 401 backstop signs the user out. `invalid` carries no `code` (apps treat a
 * codeless 403 as a wrong PIN) but says how many tries are left (`attempts_left`); a lock adds `code: pin_locked` and `retry_after`.
 */
export function pinFailureBody(r: Exclude<PinResult, { ok: true }>) {
  switch (r.reason) {
    case "not_set":
      return { status: 400 as const, body: { error: "PIN not set up" } };
    case "locked":
      return {
        status: 403 as const,
        body: { error: "PIN locked, try again later", code: "pin_locked" as const, retry_after: r.retry_after },
      };
    default:
      return { status: 403 as const, body: { error: "Invalid PIN", attempts_left: r.attempts_left } };
  }
}
