// Blink POS authentication. blink-server mints its own short-lived JWTs for the
// POS web app (HS256, env POS_JWT_SECRET) next to an opaque rotating refresh token
// kept hashed in pos_sessions. Design: docs/superpowers/specs/2026-11-29-blink-pos-design.md §2.
// The top half is pure (node-tested in pos-auth.test.ts); the bottom half is DB.
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { env } from "../config/env";
import { normalizeGranted } from "./roles";
import { isMissingColumn, storedPermissions, cleanTitle, type Permissions } from "./pos-permissions";
import { supabaseAdmin } from "./supabase";
import type { UserRole, UserRow } from "../types/database";

// ─── Constants ───────────────────────────────────────────────────────
export const POS_ACCESS_TTL_S = 12 * 3600;
export const POS_REFRESH_TTL_S = 30 * 24 * 3600;
/** After a refresh, requests that raced with it may still refresh for this long (pos_session_refresh). */
export const POS_REFRESH_GRACE_S = 60;
export const POS_PICK_TTL_S = 5 * 60;
export const POS_HANDOFF_TTL_S = 60;
export const POS_ONBOARD_TTL_S = 60 * 60;

export type PosStaffRole = "manager" | "cashier" | "repair";

export interface PosClaims {
  typ: "pos";
  sub: string; // users.id
  sid: string; // pos_sessions.id
  store_id: string;
  staff_id?: string;
  staff_role?: PosStaffRole;
  iat: number;
  exp: number;
}
export interface PosPickClaims {
  typ: "pos_pick";
  sub: string;
  exp: number;
  iat: number;
}

/** Sign-up-in-progress token: proves a Supabase identity, grants NO till access (typ differs from "pos"). */
export interface PosOnboardClaims {
  typ: "pos_onboard";
  sub: string; // Supabase auth user id
  exp: number;
  iat: number;
}

/** What `posAuth` puts on the request (c.var.pos). `staff: null` = the store owner. */
export interface PosContext {
  storeId: string;
  sessionId: string;
  staff: { id: string; role: PosStaffRole; name: string; title?: string | null; permissions?: Permissions | null } | null;
}

// ─── Pure helpers ────────────────────────────────────────────────────
const b64url = (b: Buffer | string) => Buffer.from(b).toString("base64url");
const sign = (data: string, secret: string) => createHmac("sha256", secret).update(data).digest();

/** HS256 JWT. */
export function signJwt(payload: Record<string, unknown>, secret: string): string {
  const head = b64url(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const body = b64url(JSON.stringify(payload));
  return `${head}.${body}.${b64url(sign(`${head}.${body}`, secret))}`;
}

/** Verified payload, or null (bad shape / alg / signature / expired). */
export function verifyJwt<T extends { exp: number }>(
  token: string,
  secret: string,
  nowS: number = Math.floor(Date.now() / 1000)
): T | null {
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  try {
    const head = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8"));
    if (head?.alg !== "HS256") return null;
    const want = sign(`${parts[0]}.${parts[1]}`, secret);
    const got = Buffer.from(parts[2], "base64url");
    if (got.length !== want.length || !timingSafeEqual(got, want)) return null;
    const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8")) as T;
    if (typeof payload.exp !== "number" || payload.exp <= nowS) return null;
    return payload;
  } catch {
    return null;
  }
}

export const sha256Hex = (s: string) => createHash("sha256").update(s).digest("hex");

/** 32 random bytes, base64url (refresh token / handoff code). */
export const randomToken = (bytes = 32) => randomBytes(bytes).toString("base64url");

export function buildAccessClaims(
  s: { userId: string; sessionId: string; storeId: string; staff?: { id: string; role: PosStaffRole } | null },
  nowS: number = Math.floor(Date.now() / 1000)
): PosClaims {
  return {
    typ: "pos",
    sub: s.userId,
    sid: s.sessionId,
    store_id: s.storeId,
    ...(s.staff ? { staff_id: s.staff.id, staff_role: s.staff.role } : {}),
    iat: nowS,
    exp: nowS + POS_ACCESS_TTL_S,
  };
}

/** Owner always passes; staff passes when its role is listed. */
export function posRoleAllowed(staff: { role: PosStaffRole } | null, roles: readonly PosStaffRole[]): boolean {
  return staff === null || roles.includes(staff.role);
}

/** An account can use the POS when `merchant` is among its roles (active OR granted). */
export function holdsMerchant(user: { role?: string | null; granted_roles?: readonly string[] | null }): boolean {
  return normalizeGranted(user.granted_roles, user.role).includes("merchant");
}

/** The link the app opens: `${POS_PUBLIC_URL}/auth/handoff?code=…`. */
export const handoffUrl = (base: string, code: string) => `${base.replace(/\/$/, "")}/auth/handoff?code=${encodeURIComponent(code)}`;

/** 4–6 digit staff PIN. */
export const isValidStaffPin = (pin: string) => /^\d{4,6}$/.test(pin);

// ─── Config ──────────────────────────────────────────────────────────
export class PosNotConfigured extends Error {
  readonly name = "PosNotConfigured";
  constructor() {
    super("Blink POS is not configured on this server (POS_JWT_SECRET)");
  }
}
export const posNotConfiguredBody = { error: "Blink POS is not configured", code: "pos_not_configured" } as const;

export function posSecret(): string {
  if (!env.POS_JWT_SECRET) throw new PosNotConfigured();
  return env.POS_JWT_SECRET;
}

export function signPosAccess(claims: PosClaims): string {
  return signJwt(claims as unknown as Record<string, unknown>, posSecret());
}
export function verifyPosAccess(token: string): PosClaims | null {
  const c = verifyJwt<PosClaims>(token, posSecret());
  return c && c.typ === "pos" && c.sub && c.sid && c.store_id ? c : null;
}
export function signPickToken(userId: string, nowS: number = Math.floor(Date.now() / 1000)): string {
  const claims: PosPickClaims = { typ: "pos_pick", sub: userId, iat: nowS, exp: nowS + POS_PICK_TTL_S };
  return signJwt(claims as unknown as Record<string, unknown>, posSecret());
}
export function verifyPickToken(token: string): PosPickClaims | null {
  const c = verifyJwt<PosPickClaims>(token, posSecret());
  return c && c.typ === "pos_pick" && c.sub ? c : null;
}

export function signOnboardToken(authUserId: string, nowS: number = Math.floor(Date.now() / 1000)): string {
  const claims: PosOnboardClaims = { typ: "pos_onboard", sub: authUserId, iat: nowS, exp: nowS + POS_ONBOARD_TTL_S };
  return signJwt(claims as unknown as Record<string, unknown>, posSecret());
}
export function verifyOnboardToken(token: string): PosOnboardClaims | null {
  const c = verifyJwt<PosOnboardClaims>(token, posSecret());
  return c && c.typ === "pos_onboard" && c.sub ? c : null;
}

// ─── Pure: onboarding decision ───────────────────────────────────────
export type OnboardingStep = "account" | "store" | "review";

/**
 * Where a verified identity stands. `null` = nothing left to onboard (it has an
 * active store: sign in / pick a store).
 *  - no users row, or a row without the merchant role -> "account"
 *  - merchant with no store -> "store"
 *  - merchant whose stores are all non-active (under review…) -> "review"
 */
export function onboardingStep(
  row: { role?: string | null; granted_roles?: readonly string[] | null } | null,
  stores: readonly { status: string }[]
): { step: OnboardingStep; account_exists: boolean } | null {
  if (!row) return { step: "account", account_exists: false };
  if (!holdsMerchant(row)) return { step: "account", account_exists: true };
  if (stores.length === 0) return { step: "store", account_exists: true };
  if (!stores.some((s) => s.status === "active")) return { step: "review", account_exists: true };
  return null;
}

/** "Jane Marie Doe" -> first Jane, middle Marie, last Doe; "Jane Doe" -> Jane / Doe; "Jane" -> first only. */
export function splitFullName(full: string | null | undefined): { first_name: string | null; middle_name: string | null; last_name: string | null } {
  const parts = (full ?? "").trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return { first_name: null, middle_name: null, last_name: null };
  if (parts.length === 1) return { first_name: parts[0], middle_name: null, last_name: null };
  return { first_name: parts[0], middle_name: parts.length > 2 ? parts.slice(1, -1).join(" ") : null, last_name: parts[parts.length - 1] };
}

export interface OnboardingPrefill {
  first_name: string | null;
  middle_name: string | null;
  last_name: string | null;
  email: string | null;
  phone: string | null;
}

/** Form defaults: the users row when there is one, else what the identity provider knows. */
export function onboardingPrefill(
  row: { first_name?: string | null; middle_name?: string | null; last_name?: string | null; email?: string | null; phone_number?: string | null } | null,
  authUser: { phone?: string | null; email?: string | null; user_metadata?: Record<string, any> | null }
): OnboardingPrefill {
  const authPhone = authUser.phone ? (authUser.phone.startsWith("+") ? authUser.phone : `+${authUser.phone}`) : null;
  if (row) {
    return {
      first_name: row.first_name || null,
      middle_name: row.middle_name || null,
      last_name: row.last_name || null,
      email: row.email || authUser.email || null,
      phone: row.phone_number || authPhone,
    };
  }
  const meta = authUser.user_metadata ?? {};
  const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : null);
  const given = str(meta.given_name);
  const family = str(meta.family_name);
  const split = given || family ? { first_name: given, middle_name: null, last_name: family } : splitFullName(str(meta.full_name) ?? str(meta.name));
  return { ...split, email: authUser.email || null, phone: authPhone };
}

export type PosMerchantAccess = "orders" | "manage" | "account";
const ID = "[^/]+";
type Rule = [RegExp, RegExp];
const MANAGE_RULES: Rule[] = [
  [/^GET$/, /^\/merchant\/stores$/],
  [/^(GET|PATCH)$/, new RegExp(`^/merchant/stores/${ID}$`)],
  [/^(GET|PUT)$/, new RegExp(`^/merchant/stores/${ID}/categories$`)],
  [/^(GET|POST)$/, new RegExp(`^/merchant/stores/${ID}/(packs|products|drivers|customers)$`)],
  [/^GET$/, new RegExp(`^/merchant/stores/${ID}/(pack-suggestions|invite-link)$`)],
  [/^POST$/, new RegExp(`^/merchant/stores/${ID}/(resubmit|invite-link/reset)$`)],
  [/^(PATCH|DELETE)$/, new RegExp(`^/merchant/(packs|products|drivers|store-customers)/${ID}$`)],
  [/^GET$/, new RegExp(`^/merchant/products/${ID}/price-history$`)],
  [/^GET$/, /^\/merchant\/(library|required-actions|strategy|dashboard|riders\/lookup)$/],
  [/^(GET|POST)$/, /^\/merchant\/strategy\/chat$/],
  [/^PATCH$/, new RegExp(`^/merchant/suggestions/${ID}$`)],
  [/^POST$/, /^\/merchant\/uploads$/],
  [/^GET$/, /^\/notifications$/],
  [/^PATCH$/, /^\/notifications\/read-all$/],
  [/^GET$/, new RegExp(`^/notifications/${ID}$`)],
  [/^PATCH$/, new RegExp(`^/notifications/${ID}/read$`)],
];
/** The merchant account itself — owner only, across all their stores. */
const ACCOUNT_RULES: Rule[] = [
  [/^POST$/, /^\/merchant\/stores$/],
  [/^GET$/, /^\/merchant\/(dashboard\/global|dues|earnings)$/],
  [/^POST$/, /^\/merchant\/dues\/pay$/],
  [/^GET$/, /^\/payments\/methods$/],
  [/^GET$/, /^\/blink-cash\/settings$/],
  [/^GET$/, new RegExp(`^/payments/${ID}$`)],
  [/^POST$/, new RegExp(`^/payments/${ID}/cancel$`)],
  // The merchant wallet: withdraw at an agent (fee quote, request + QR, status, cancel) and the list of requests.
  // These routes act on the MERCHANT wallet for a POS session (cashCallerRole); deposits / agent processing stay app-only.
  [/^GET$/, /^\/transactions$/],
  [/^POST$/, /^\/transactions\/(quote|withdrawal)$/],
  [/^GET$/, new RegExp(`^/transactions/${ID}$`)],
  [/^POST$/, new RegExp(`^/transactions/${ID}/cancel$`)],
  // Support chat (merchant side only; the staff/agent endpoints stay app-only). The thread is
  // the owner's own, shared with their app (see supportChatCaller), so till staff are refused.
  [/^POST$/, /^\/support-chat\/conversations$/],
  [/^(GET|POST)$/, new RegExp(`^/support-chat/conversations/${ID}/messages$`)],
  [/^POST$/, new RegExp(`^/support-chat/conversations/${ID}/(escalate|rate)$`)],
  [/^(GET|PATCH)$/, /^\/auth\/profile$/],
  [/^POST$/, /^\/auth\/(avatar|pin\/setup|pin\/change|pin\/verify|pin\/reset\/send|pin\/reset\/verify|account\/deletion-request)$/],
];
/** Reads the owner may make across ALL their stores ("All stores" mode); edits stay on the session's store. */
const OWNER_WIDE_READS: Rule[] = [
  [/^GET$/, /^\/merchant\/stores$/],
  [/^GET$/, new RegExp(`^/merchant/stores/${ID}$`)],
  [/^GET$/, /^\/merchant\/dashboard$/],
];
/** `path` without the deploy's BASE_PATH (a whole segment only: "/blink" never eats "/blink-cash"). */
const stripBasePath = (path: string, basePath: string) =>
  basePath && (path === basePath || path.startsWith(`${basePath}/`)) ? path.slice(basePath.length) || "/" : path;
const norm = (path: string, basePath: string) => {
  const p = stripBasePath(path, basePath);
  return p.length > 1 ? p.replace(/\/+$/, "") : p;
};
const hits = (rules: Rule[], method: string, path: string) => rules.some(([mr, pr]) => mr.test(method) && pr.test(path));

/**
 * Which app (Supabase-JWT) endpoints a POS token may also call, so the POS uses
 * the very same merchant features and rules as the app:
 *  - "orders": merchant order endpoints (incl. riders / assign / offer) — any till role but repair;
 *  - "manage": store settings, categories, packs, products + price history, library,
 *    drivers, private-store customers + invite link, dashboard, required actions,
 *    strategy + Blink AI, uploads, notifications — owner or manager, on the session's store;
 *  - "account": create a store, all-stores dashboard, dues + pay, earnings, payments, wallet withdrawals,
 *    profile / avatar / PIN, account deletion, support chat — the owner only, account-wide.
 * Everything else (admin, other roles' endpoints…) stays app-only.
 */
export function posMerchantAccess(method: string, path: string, basePath = ""): PosMerchantAccess | null {
  const p = norm(path, basePath);
  const m = method.toUpperCase();
  if (/^\/merchant\/orders(\/|$)/.test(p)) return "orders";
  if (hits(ACCOUNT_RULES, m, p)) return "account";
  return hits(MANAGE_RULES, m, p) ? "manage" : null;
}

/** True when the owner may read this across all their stores (not limited to the session's store). */
export function isOwnerWideRead(method: string, path: string, basePath = ""): boolean {
  return hits(OWNER_WIDE_READS, method.toUpperCase(), norm(path, basePath));
}

/**
 * The notification feed a request reads. A POS session is always the merchant's,
 * whatever role the owner's account is currently switched to in the app; the app
 * itself keeps reading the active role's feed.
 */
export function notificationFeedRole(user: { role: UserRole }, pos: PosContext | undefined): UserRole {
  return pos ? "merchant" : user.role;
}

/**
 * Who a support-chat request acts as. A POS session is the owner acting as the
 * merchant (same thread the app shows for the merchant role, whatever role the
 * account is switched to) and never as Blink staff, even if the account has a staff_role.
 */
export function supportChatCaller(
  user: { id: string; role: UserRole; staff_role?: string | null },
  pos: PosContext | undefined
): { id: string; role: UserRole; isStaff: boolean } {
  return { id: user.id, role: notificationFeedRole(user, pos), isStaff: !pos && !!user.staff_role };
}

/** What a locked till may still call: list staff, unlock, owner PIN back, profile, sign out, and background sync. */
const LOCKED_ALLOWED = /^\/pos\/(staff\/(pick|unlock|lock)|me|auth\/logout|usage|sync\/(push|pull|heartbeat))\/?$/;
export function allowedWhileLocked(path: string, basePath = ""): boolean {
  return LOCKED_ALLOWED.test(stripBasePath(path, basePath));
}

// ─── DB: sessions & tokens ───────────────────────────────────────────
export interface PosSessionRow {
  id: string;
  store_id: string;
  user_id: string;
  staff_id: string | null;
  refresh_hash: string;
  expires_at: string;
  revoked_at: string | null;
}

export interface PosTokenResponse {
  access_token: string;
  refresh_token: string;
  /** ISO time the access token expires. */
  expires_at: string;
  user: { id: string; full_name: string; phone: string | null; avatar: string | null };
  store: { id: string; name: string; logo: string | null };
  staff: { id: string; name: string; role: PosStaffRole; title: string | null; permissions: Permissions | null } | null;
}

const fullName = (u: { first_name?: string | null; middle_name?: string | null; last_name?: string | null }) =>
  [u.first_name, u.last_name].filter(Boolean).join(" ").trim();

// A revoked/rotated session is checked on every request; a short cache (≤ 30 s) keeps that cheap.
// Everything that changes who the session is (unlock/lock/rotate/logout/staff edits) calls forgetPosSession.
const SESSION_CACHE_MS = 30_000;
export type PosPrincipalState =
  | { ok: true; user: UserRow; staff: PosContext["staff"]; staffId: string | null; locked: boolean }
  | { ok: false; reason: "ended" | "not_merchant" | "store_gone" };
const sessionCache = new Map<string, { until: number; state: PosPrincipalState }>();
export const forgetPosSession = (sid?: string) => (sid ? sessionCache.delete(sid) : sessionCache.clear());

/**
 * Everything `posAuth` needs about a token's session in one cached lookup: the
 * session is alive, its current staff is still active, the user is still a
 * merchant and still owns the (active) store. "error" = DB unreachable (503).
 */
export async function posPrincipal(sid: string, userId: string, storeId: string): Promise<PosPrincipalState | "error"> {
  const hit = sessionCache.get(sid);
  if (hit && hit.until > Date.now()) return hit.state;
  const loadSession = (staffCols: string) =>
    supabaseAdmin
      .from("pos_sessions")
      .select(`user_id, store_id, staff_id, expires_at, revoked_at, locked_at, staff:pos_staff(${staffCols})`)
      .eq("id", sid)
      .maybeSingle();
  const [sess0, userRes, store] = await Promise.all([
    loadSession("id, name, role, is_active, title, permissions"),
    supabaseAdmin.from("users").select("*").eq("id", userId).maybeSingle(),
    loadPosStore(userId, storeId).catch(() => "error" as const),
  ]);
  // A server deployed before 20261214120000_pos_staff_permissions.sql: read without the new columns (= no overrides).
  const sess = isMissingColumn(sess0.error) ? await loadSession("id, name, role, is_active") : sess0;
  if (sess.error || userRes.error || store === "error") return "error";
  const row = sess.data as any;
  let state: PosPrincipalState;
  if (!row || row.revoked_at || Date.parse(row.expires_at) <= Date.now() || row.user_id !== userId || row.store_id !== storeId) {
    state = { ok: false, reason: "ended" };
  } else if (row.staff_id && row.staff?.is_active === false) {
    state = { ok: false, reason: "ended" };
  } else if (!userRes.data || !holdsMerchant(userRes.data as UserRow)) {
    state = { ok: false, reason: "not_merchant" };
  } else if (!store || store.status !== "active") {
    state = { ok: false, reason: "store_gone" };
  } else {
    state = {
      ok: true,
      user: userRes.data as UserRow,
      staffId: (row.staff_id as string | null) ?? null,
      locked: !!row.locked_at,
      staff:
        row.staff_id && row.staff
          ? { id: row.staff.id, role: row.staff.role, name: row.staff.name, title: cleanTitle(row.staff.title), permissions: storedPermissions(row.staff.permissions) }
          : null,
    };
  }
  sessionCache.set(sid, { until: Date.now() + SESSION_CACHE_MS, state });
  return state;
}

/** The store if `userId` owns it and it is active (the POS only runs on live stores). */
export async function loadPosStore(userId: string, storeId: string) {
  const { data, error } = await supabaseAdmin
    .from("stores")
    .select("id, name, logo, image, status, owner_id")
    .eq("id", storeId)
    .eq("owner_id", userId)
    .maybeSingle();
  if (error) throw new Error(error.message);
  return data as { id: string; name: string; logo: string | null; image: string; status: string; owner_id: string } | null;
}

/** Stores the merchant could sign in to (any status — the app shows the status). */
export async function listPosStores(userId: string) {
  const { data } = await supabaseAdmin
    .from("stores")
    .select("id, name, logo, image, status")
    .eq("owner_id", userId)
    .order("is_primary", { ascending: false })
    .order("created_at", { ascending: true });
  return ((data ?? []) as { id: string; name: string; logo: string | null; image: string; status: string }[]).map((s) => ({
    id: s.id,
    name: s.name,
    logo: s.logo || s.image || null,
    status: s.status,
  }));
}

/** Build the token response for a session (the caller already rotated / created `refreshToken`). */
async function respond(
  session: Pick<PosSessionRow, "id" | "store_id" | "user_id" | "staff_id">,
  refreshToken: string
): Promise<PosTokenResponse | null> {
  const loadStaff = async (cols: string) =>
    session.staff_id
      ? await supabaseAdmin.from("pos_staff").select(cols).eq("id", session.staff_id).eq("store_id", session.store_id).maybeSingle()
      : { data: null, error: null };
  const [{ data: user }, store, staff0] = await Promise.all([
    supabaseAdmin.from("users").select("id, first_name, middle_name, last_name, phone_number, profile_picture").eq("id", session.user_id).maybeSingle(),
    loadPosStore(session.user_id, session.store_id),
    loadStaff("id, name, role, is_active, title, permissions"),
  ]);
  if (!user || !store) return null;
  // Before 20261214120000_pos_staff_permissions.sql is applied: read without the new columns.
  const staff = isMissingColumn(staff0.error) ? await loadStaff("id, name, role, is_active") : staff0;
  const raw = staff.data as { id: string; name: string; role: PosStaffRole; is_active: boolean; title?: unknown; permissions?: unknown } | null;
  const st = raw ? { ...raw, title: cleanTitle(raw.title), permissions: storedPermissions(raw.permissions) } : null;
  // A session bound to a staff member that is gone / deactivated must NOT fall back
  // to owner rights: it is dead (the till goes back to the sign-in screen).
  if (session.staff_id && !(st && st.is_active)) return null;
  const activeStaff = st;
  const claims = buildAccessClaims({
    userId: session.user_id,
    sessionId: session.id,
    storeId: session.store_id,
    staff: activeStaff,
  });
  const u = user as any;
  return {
    access_token: signPosAccess(claims),
    refresh_token: refreshToken,
    expires_at: new Date(claims.exp * 1000).toISOString(),
    user: { id: u.id, full_name: fullName(u), phone: u.phone_number ?? null, avatar: u.profile_picture ?? null },
    store: { id: store.id, name: store.name, logo: store.logo || store.image || null },
    staff: activeStaff ? { id: activeStaff.id, name: activeStaff.name, role: activeStaff.role, title: activeStaff.title, permissions: activeStaff.permissions } : null,
  };
}

/** New session (owner, no staff unlocked) + its first tokens. */
export async function createPosSession(userId: string, storeId: string, userAgent?: string | null): Promise<PosTokenResponse | null> {
  const refresh = randomToken();
  const { data, error } = await supabaseAdmin
    .from("pos_sessions")
    .insert({
      user_id: userId,
      store_id: storeId,
      refresh_hash: sha256Hex(refresh),
      user_agent: userAgent ?? null,
      expires_at: new Date(Date.now() + POS_REFRESH_TTL_S * 1000).toISOString(),
      last_used_at: new Date().toISOString(),
    })
    .select("id, store_id, user_id, staff_id")
    .single();
  if (error || !data) throw new Error(error?.message ?? "Could not create the POS session");
  return respond(data as PosSessionRow, refresh);
}

/**
 * Rotate the session's refresh token (30 d from now) and optionally change its
 * store / staff, then answer with fresh tokens. `patch.staff_id: null` = owner.
 */
export async function rotatePosSession(
  sessionId: string,
  patch: { store_id?: string; staff_id?: string | null; locked_at?: string | null } = {}
): Promise<PosTokenResponse | null> {
  const refresh = randomToken();
  const { data, error } = await supabaseAdmin
    .from("pos_sessions")
    .update({
      ...patch,
      refresh_hash: sha256Hex(refresh),
      // A deliberate change of the session (unlock, lock, store switch): tokens from before it are dead.
      alt_refresh_hashes: [],
      prev_refresh_hash: null,
      refresh_rotated_at: new Date().toISOString(),
      expires_at: new Date(Date.now() + POS_REFRESH_TTL_S * 1000).toISOString(),
      last_used_at: new Date().toISOString(),
    })
    .eq("id", sessionId)
    .is("revoked_at", null)
    .select("id, store_id, user_id, staff_id")
    .maybeSingle();
  if (error) throw new Error(error.message);
  if (!data) return null;
  forgetPosSession(sessionId);
  return respond(data as PosSessionRow, refresh);
}

/** Exchange a refresh token for new tokens (rotating it). Null = invalid / expired / revoked. */
export async function refreshPosSession(refreshToken: string): Promise<PosTokenResponse | null> {
  // sha256 hex: safe to place in the filter string.
  const hash = sha256Hex(refreshToken);
  // Current token, a sibling handed out during a refresh race, or the token just used for the last
  // rotation (pos_session_refresh decides whether that last one is still inside its grace window).
  const { data, error } = await supabaseAdmin
    .from("pos_sessions")
    .select("id, store_id, user_id, staff_id, expires_at, revoked_at")
    .or(`refresh_hash.eq.${hash},alt_refresh_hashes.cs.{${hash}},prev_refresh_hash.eq.${hash}`)
    .limit(1)
    .maybeSingle();
  if (error) throw new Error(error.message);
  const s = data as PosSessionRow | null;
  if (!s || s.revoked_at || Date.parse(s.expires_at) <= Date.now()) return null;
  // The store must still be the user's and the account must still be a merchant.
  const store = await loadPosStore(s.user_id, s.store_id);
  if (!store || store.status !== "active") return null;

  // Atomic (row lock): two requests of the same till refreshing together BOTH get a token that
  // stays valid, instead of the second one invalidating the first (which signed the till out).
  const refresh = randomToken();
  const rotated = await supabaseAdmin.rpc("pos_session_refresh", {
    p_hash: hash,
    p_new_hash: sha256Hex(refresh),
    p_expires_at: new Date(Date.now() + POS_REFRESH_TTL_S * 1000).toISOString(),
    p_grace_s: POS_REFRESH_GRACE_S,
  });
  if (rotated.error) throw new Error(rotated.error.message);
  if (!rotated.data) return null;
  forgetPosSession(s.id);
  return respond(rotated.data as PosSessionRow, refresh);
}

export async function revokePosSession(sessionId: string) {
  await supabaseAdmin.from("pos_sessions").update({ revoked_at: new Date().toISOString() }).eq("id", sessionId).is("revoked_at", null);
  forgetPosSession(sessionId);
}

// ─── DB: app → POS handoff ───────────────────────────────────────────
/** Mint a single-use code (60 s). Only sha256(code) is stored. */
export async function createHandoffCode(userId: string, storeId: string): Promise<string> {
  const code = randomToken(24);
  const { error } = await supabaseAdmin.from("pos_handoff_codes").insert({
    code_hash: sha256Hex(code),
    user_id: userId,
    store_id: storeId,
    expires_at: new Date(Date.now() + POS_HANDOFF_TTL_S * 1000).toISOString(),
  });
  if (error) throw new Error(error.message);
  return code;
}

/** Consume a handoff code atomically (the UPDATE claims it). Null = unknown / used / expired. */
export async function consumeHandoffCode(code: string): Promise<{ userId: string; storeId: string } | null> {
  const { data, error } = await supabaseAdmin
    .from("pos_handoff_codes")
    .update({ used_at: new Date().toISOString() })
    .eq("code_hash", sha256Hex(code))
    .is("used_at", null)
    .gt("expires_at", new Date().toISOString())
    .select("user_id, store_id")
    .maybeSingle();
  if (error) throw new Error(error.message);
  return data ? { userId: (data as any).user_id, storeId: (data as any).store_id } : null;
}
