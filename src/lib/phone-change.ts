// Changing an account's own phone number: pure rules (no I/O).
import { phoneKey } from "./phone-key";

/** `code` of the 400 from PATCH /auth/profile when it carries a different number. */
export const PHONE_VERIFICATION_REQUIRED = "phone_verification_required";

/** `code` of the 400 when the account has a Blink PIN and the request left it out. */
export const PIN_REQUIRED = "pin_required";

/** `code` of the 400 when the SMS code is wrong or expired. */
export const INVALID_CODE = "invalid_code";

/**
 * The same number in any spelling ("0555…", "+213555…", and "+2130555…", which
 * old app versions sent). An empty saved number matches nothing.
 */
export function samePhone(saved: string | null | undefined, next: string): boolean {
  return !!saved && phoneKey(saved) === phoneKey(next);
}

/**
 * A profile PATCH never changes the number: that takes the SMS code. The saved
 * number sent back unchanged is dropped (older apps always send it), so a save
 * can't rewrite its spelling either.
 */
export function withoutPhone<T extends { phone_number?: string }>(
  body: T,
  saved: string | null | undefined,
): { ok: true; body: Omit<T, "phone_number"> } | { ok: false } {
  const { phone_number, ...rest } = body;
  if (phone_number !== undefined && !samePhone(saved, phone_number)) return { ok: false };
  return { ok: true, body: rest };
}
