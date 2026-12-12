/**
 * Multi-role accounts — pure rules (no I/O; node-tested in roles.test.ts).
 *
 * One person, many roles: `users.granted_roles` lists every role unlocked on
 * the account and `users.role` is the ACTIVE one, which requireRole, RLS and
 * realtime keep reading. Every account always holds `customer`, and the active
 * role is always granted. The DB keeps the same invariant for every writer
 * (trigger in 20261010232026_users_granted_roles.sql).
 */

/** The app personas, in `user_role` enum order. */
export const APP_ROLES = ["customer", "rider", "merchant", "agent"] as const;
export type AppRole = (typeof APP_ROLES)[number];

/** Roles a signed-in account can unlock from Become a Partner. */
export const PARTNER_ROLES = ["rider", "merchant", "agent"] as const;
export type PartnerRole = (typeof PARTNER_ROLES)[number];

/** `code` of the 403 body when switching to a role the account doesn't hold. */
export const ROLE_NOT_GRANTED = "role_not_granted";

/** `code` of the 409 body when a sign-up names a role the account doesn't hold. */
export const ROLE_NOT_HELD = "role_not_held";

/** `code` of the 409 body when a phone number is already linked to another account. */
export const PHONE_IN_USE = "phone_in_use";

/** `code` of the 403 body when a phone link names a number saved on a different account. */
export const PHONE_OWNER_MISMATCH = "phone_owner_mismatch";

/** `code` of the 409 body when a sign-up's email already belongs to another account. */
export const EMAIL_IN_USE = "email_in_use";

/** `code` of the 403 body when the account's sign-up role may not add the role. */
export const ROLE_NOT_ALLOWED = "role_not_allowed";

/** `code` of the 400 body when a role needs a verified business number and none was sent. */
export const BUSINESS_PHONE_REQUIRED = "business_phone_required";

/** `code` of the 400 body when the business number is the account's own number. */
export const BUSINESS_PHONE_IS_PERSONAL = "business_phone_is_personal";

/** `code` of the 409 body when the business number is already an account's or a business's number. */
export const BUSINESS_PHONE_IN_USE = "business_phone_in_use";

/** `code` of the 409 body when a rider with assigned work tries to leave rider. */
export const ACTIVE_JOB = "active_job";

/**
 * `order_status` values that end a job. Any other order assigned to a rider is
 * active work: in progress (heading_to_store → on_the_way) or booked (a
 * scheduled job stays `searching` with `rider_id` set). Rides and parcels are
 * `orders` rows too (order_type ride / courier).
 */
export const FINAL_ORDER_STATUSES = ["delivered", "canceled", "merchant_rejected"] as const;

export function isAppRole(role: unknown): role is AppRole {
  return typeof role === "string" && (APP_ROLES as readonly string[]).includes(role);
}

/**
 * The canonical granted set: known roles only, deduplicated, always with
 * `customer` (and `active` when given), in enum order.
 */
export function normalizeGranted(
  granted: readonly string[] | null | undefined,
  active?: string | null,
): AppRole[] {
  const held = new Set<string>([...(granted ?? []), "customer"]);
  if (active) held.add(active);
  return APP_ROLES.filter((role) => held.has(role));
}

/** `granted_roles` of a brand-new account: the role chosen at sign-up, plus customer. */
export function initialGrantedRoles(chosen: AppRole): AppRole[] {
  return normalizeGranted([chosen]);
}

/**
 * Unlock a partner `role`. `added` is false when the account already held it
 * (idempotent) or when `role` isn't a partner role (self-unlock is partner-only).
 */
export function grantRole(
  granted: readonly string[] | null | undefined,
  role: PartnerRole,
): { granted: AppRole[]; added: boolean } {
  const current = normalizeGranted(granted);
  if (!(PARTNER_ROLES as readonly string[]).includes(role)) return { granted: current, added: false };
  if (current.includes(role)) return { granted: current, added: false };
  return { granted: normalizeGranted([...current, role]), added: true };
}

/**
 * May the account make `role` its active role? Callers must pass the
 * normalised granted set: `normalizeGranted(granted, activeRole)`.
 */
export function canActivate(granted: readonly string[] | null | undefined, role: string): boolean {
  return isAppRole(role) && normalizeGranted(granted).includes(role);
}

/** Switching away from rider: dispatch must stop offering this person jobs. */
export function leavesRider(from: string | null | undefined, to: string): boolean {
  return from === "rider" && to !== "rider";
}

/**
 * May the account switch from `from` to `to`? Nobody stops being a rider
 * mid-delivery: leaving rider needs zero assigned jobs (in progress or booked).
 * Leaving merchant / agent / customer is never blocked.
 */
export function canLeaveRole(
  from: string | null | undefined,
  to: string,
  work: { activeJobCount: number },
): boolean {
  return !leavesRider(from, to) || work.activeJobCount === 0;
}

/**
 * A sign-up / social sync that names a role conflicts only when the existing
 * account doesn't hold it. `customer` never conflicts: every account holds it.
 */
export function signUpConflict(
  existing: { role: string; granted_roles?: readonly string[] | null },
  chosen: string,
): boolean {
  return !canActivate(normalizeGranted(existing.granted_roles, existing.role), chosen);
}

/** 409 copy for a sign-up that names a role the account doesn't hold. */
export function roleConflictMessage(existingRole: string, chosen: string): string {
  return `This account already exists. Sign in, switch to Customer if needed, then add ${chosen} from Profile → Become a Partner.`;
}

/**
 * What each sign-up role may add from Become a Partner. A customer sign-up
 * may add every partner role; an agent or a rider may add merchant (never each
 * other); a merchant may add agent (never rider). Customer needs no entry:
 * every account holds it.
 */
export const ADDABLE_ROLES: Record<AppRole, readonly PartnerRole[]> = {
  customer: ["rider", "merchant", "agent"],
  rider: ["merchant"],
  merchant: ["agent"],
  agent: ["merchant"],
};

/** The partner roles an account that signed up as `signupRole` may add. */
export function addableRoles(signupRole: string | null | undefined): readonly PartnerRole[] {
  return ADDABLE_ROLES[isAppRole(signupRole) ? signupRole : "customer"];
}

/** May an account that signed up as `signupRole` add `role`? */
export function canAddRole(signupRole: string | null | undefined, role: string): boolean {
  return (addableRoles(signupRole) as readonly string[]).includes(role);
}

/** Roles that keep a verified business number (`business_phones.role`). */
export const BUSINESS_PHONE_ROLES = ["merchant", "agent"] as const;
export type BusinessPhoneRole = (typeof BUSINESS_PHONE_ROLES)[number];

/**
 * Does adding `role` need a business number (a second number, never the
 * account's own)? Merchant always. Agent only on an account that is already a
 * merchant, and then a number of its own, apart from the merchant one.
 */
export function needsBusinessPhone(
  role: PartnerRole,
  held: readonly string[],
): role is BusinessPhoneRole {
  if (role === "merchant") return true;
  return role === "agent" && held.includes("merchant");
}

/**
 * The roles the app lets an account use: every role it holds. Any account can
 * be a simple user, so `customer` shows whatever the sign-up role.
 */
export function usableRoles(
  _signupRole: string | null | undefined,
  granted: readonly string[] | null | undefined,
  active?: string | null,
): AppRole[] {
  return normalizeGranted(granted, active);
}

/**
 * The roles that keep an account alive when one is deleted. A customer
 * sign-up: every role it holds. A rider / merchant / agent sign-up: its
 * partner roles only, because the customer it was granted is not what the
 * person signed up for.
 */
function rolesThatKeepAccount(
  signupRole: string | null | undefined,
  granted: readonly string[] | null | undefined,
  active?: string | null,
): AppRole[] {
  const held = normalizeGranted(granted, active);
  if (!signupRole || signupRole === "customer") return held;
  const partners = held.filter((role) => role !== "customer");
  return partners.length ? partners : held;
}

export type DeletionScope = "account" | "role";

/**
 * What "delete" in `role` removes: only that role while the account keeps
 * another role that counts (rolesThatKeepAccount), else the whole account. Customer is the account itself
 * (every account holds it), so deleting there always deletes the account.
 */
export function deletionScope(
  role: string,
  signupRole: string | null | undefined,
  granted: readonly string[] | null | undefined,
): DeletionScope {
  if (role === "customer") return "account";
  const rest = rolesThatKeepAccount(signupRole, granted, role).filter((r) => r !== role);
  return rest.length ? "role" : "account";
}

/** The roles a deletion must clear (blockers + leaving side effects): the one role, or every role held. */
export function rolesToClear(
  scope: DeletionScope,
  role: string,
  granted: readonly string[] | null | undefined,
): AppRole[] {
  if (scope === "role") return isAppRole(role) ? [role] : [];
  return normalizeGranted(granted, role);
}

/**
 * Every way `users.phone_number` may hold this number: E.164 ("+213550000001")
 * and, for an Algerian number, the local form older rows keep ("0550000001").
 */
export function phoneSpellings(phone: string): string[] {
  const full = phone.startsWith("+") ? phone : `+${phone}`;
  return full.startsWith("+213") ? [full, `0${full.slice(4)}`] : [full];
}
