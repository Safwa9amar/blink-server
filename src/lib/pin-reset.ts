// Abuse limits for the forgot-PIN SMS flow (POST /auth/pin/reset/send + /verify).
// Pure decisions over the users.pin_reset_* counters; the routes persist them with
// a compare-and-set so parallel requests cannot dodge a limit.
//
//   verify: every attempt is counted BEFORE the code is checked. The 5th attempt
//           since the last send / success locks the flow for 15 minutes.
//   send:   60 s between texts, at most 5 per rolling hour; refused while locked.
//           A new text restarts the attempt counter.
export const PIN_RESET_MAX_ATTEMPTS = 5;
export const PIN_RESET_LOCK_MS = 15 * 60 * 1000;
export const PIN_RESET_SEND_COOLDOWN_MS = 60 * 1000;
export const PIN_RESET_SEND_MAX_PER_HOUR = 5;
export const PIN_RESET_SEND_WINDOW_MS = 60 * 60 * 1000;

export interface PinResetState {
  failed: number;
  lockedUntil: string | null;
  lastSentAt: string | null;
  sendWindowStart: string | null;
  sendCount: number;
}

export type PinResetRefusal = {
  ok: false;
  code: "pin_reset_locked" | "pin_reset_rate_limited";
  retry_after: number;
};

const secondsUntil = (ms: number, now: Date) => Math.max(1, Math.ceil((ms - now.getTime()) / 1000));

function lockLeft(s: PinResetState, now: Date): number {
  if (!s.lockedUntil) return 0;
  const until = Date.parse(s.lockedUntil);
  return until > now.getTime() ? secondsUntil(until, now) : 0;
}

/** May a verify attempt run now? When yes, `next` is the counter state to store first. */
export function checkVerifyAttempt(
  s: PinResetState,
  now: Date = new Date()
): PinResetRefusal | { ok: true; next: { failed: number; lockedUntil: string | null } } {
  const left = lockLeft(s, now);
  if (left) return { ok: false, code: "pin_reset_locked", retry_after: left };
  // A lock that has run out starts a fresh count.
  const failed = (s.lockedUntil ? 0 : s.failed) + 1;
  const lockedUntil = failed >= PIN_RESET_MAX_ATTEMPTS ? new Date(now.getTime() + PIN_RESET_LOCK_MS).toISOString() : null;
  return { ok: true, next: { failed, lockedUntil } };
}

/** May an SMS be sent now? When yes, `next` is the state to store (counts the send, restarts attempts). */
export function checkSend(
  s: PinResetState,
  now: Date = new Date()
): PinResetRefusal | { ok: true; next: Omit<PinResetState, never> } {
  const left = lockLeft(s, now);
  if (left) return { ok: false, code: "pin_reset_locked", retry_after: left };
  if (s.lastSentAt) {
    const until = Date.parse(s.lastSentAt) + PIN_RESET_SEND_COOLDOWN_MS;
    if (until > now.getTime()) return { ok: false, code: "pin_reset_rate_limited", retry_after: secondsUntil(until, now) };
  }
  let windowStart = s.sendWindowStart;
  let count = s.sendCount;
  if (!windowStart || Date.parse(windowStart) + PIN_RESET_SEND_WINDOW_MS <= now.getTime()) {
    windowStart = now.toISOString();
    count = 0;
  }
  if (count >= PIN_RESET_SEND_MAX_PER_HOUR) {
    const until = Date.parse(windowStart) + PIN_RESET_SEND_WINDOW_MS;
    return { ok: false, code: "pin_reset_rate_limited", retry_after: secondsUntil(until, now) };
  }
  return {
    ok: true,
    next: { failed: 0, lockedUntil: null, lastSentAt: now.toISOString(), sendWindowStart: windowStart, sendCount: count + 1 },
  };
}

/** Does the auth account's confirmed phone match the number saved on the profile? (digits only: auth stores it without "+") */
export function phoneConfirmedFor(
  auth: { phone?: string | null; phone_confirmed_at?: string | null } | null | undefined,
  e164Phone: string
): boolean {
  if (!auth?.phone || !auth.phone_confirmed_at) return false;
  return auth.phone.replace(/\D/g, "") === e164Phone.replace(/\D/g, "");
}
