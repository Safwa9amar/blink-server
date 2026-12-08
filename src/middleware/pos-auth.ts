// Blink POS bearer auth. See lib/pos-auth.ts and the spec §2.
import type { Context } from "hono";
import { createMiddleware } from "hono/factory";
import { env } from "../config/env";
import {
  posNotConfiguredBody,
  posPrincipal,
  posRoleAllowed,
  allowedWhileLocked,
  verifyPosAccess,
  type PosClaims,
  type PosContext,
  type PosStaffRole,
} from "../lib/pos-auth";
import { supabaseAdmin } from "../lib/supabase";
import { replayOf, replayStaff, type ReplayAuthor } from "../lib/pos-replay-trust";
import { cleanTitle, decideRequest, isMissingColumn, storedPermissions } from "../lib/pos-permissions";
import type { AuthEnv } from "./auth";

/** Verify a POS bearer token and load the principal. Returns the response to send on failure. */
export async function resolvePosToken(
  c: Context<AuthEnv>,
  token: string
): Promise<{ res: Response } | { claims: PosClaims; user: NonNullable<AuthEnv["Variables"]["user"]>; pos: PosContext }> {
  if (!env.POS_JWT_SECRET) return { res: c.json(posNotConfiguredBody, 503) };
  const claims = verifyPosAccess(token);
  if (!claims) return { res: c.json({ error: "Invalid or expired token", code: "token_expired" }, 401) };
  const state = await posPrincipal(claims.sid, claims.sub, claims.store_id);
  if (state === "error") return { res: c.json({ error: "Service temporarily unavailable, please retry" }, 503) };
  return finishPosToken(c, claims, state);
}

/**
 * The display name AND the current permissions / title of a replayed op's author (the role and id come from runOps; the
 * permissions are read here, at replay time, so an offline op is judged by what the author may do NOW). Never throws; on
 * any failure the author keeps no overrides (= the role's defaults) and no name.
 */
async function authorName(storeId: string, author: ReplayAuthor): Promise<AuthorInfo> {
  if (!author.staffId) return { name: "" };
  try {
    const load = (cols: string) => supabaseAdmin.from("pos_staff").select(cols).eq("id", author.staffId!).eq("store_id", storeId).maybeSingle();
    let res: { data: any; error: any } = await load("name, title, permissions");
    if (isMissingColumn(res.error)) res = await load("name");
    const d = res.data as { name?: string; title?: unknown; permissions?: unknown } | null;
    return { name: d?.name ?? "", title: cleanTitle(d?.title), permissions: storedPermissions(d?.permissions) };
  } catch {
    return { name: "" };
  }
}
type AuthorInfo = { name: string; title?: string | null; permissions?: ReturnType<typeof storedPermissions> };

/**
 * Everything after the session lookup. A TRUSTED in-process replay (lib/pos-replay-trust.ts: per-process secret, checked by the
 * outermost middleware) skips ONLY the till-lock refusal and carries the op author's staff/role instead of the unlocked staff's.
 * The token, the live session, the store and the stale-token check apply to it exactly as to any request.
 */
export async function finishPosToken(
  c: Context<AuthEnv>,
  claims: PosClaims,
  state: Exclude<Awaited<ReturnType<typeof posPrincipal>>, "error">,
  nameOf: (storeId: string, author: ReplayAuthor) => Promise<string | AuthorInfo> = authorName
): Promise<{ res: Response } | { claims: PosClaims; user: NonNullable<AuthEnv["Variables"]["user"]>; pos: PosContext }> {
  if (!state.ok) {
    return state.reason === "not_merchant"
      ? { res: c.json({ error: "This account is not a merchant", code: "not_merchant" }, 403) }
      : { res: c.json({ error: "POS session ended", code: "session_ended" }, 401) };
  }
  // A token minted before the till was locked/unlocked no longer matches the session.
  if ((claims.staff_id ?? null) !== state.staffId) {
    return { res: c.json({ error: "Stale POS token, refresh it", code: "stale_token" }, 401) };
  }
  const replay = replayOf(c);
  // Till locked: only the lock screen's endpoints answer until a PIN unlocks it (a trusted replay is the author's call, made when they were unlocked).
  if (state.locked && !replay && !allowedWhileLocked(c.req.path, env.BASE_PATH)) {
    return { res: c.json({ error: "The till is locked, unlock it with a PIN", code: "till_locked" }, 423 as any) };
  }
  const staff = replay ? replayStaff(replay, await nameOf(claims.store_id, replay)) : state.staff;
  return { claims, user: state.user, pos: { storeId: claims.store_id, sessionId: claims.sid, staff } };
}

/** Bearer = POS access token. Sets c.var.user / userId / pos. */
export const posAuth = createMiddleware<AuthEnv>(async (c, next) => {
  const header = c.req.header("Authorization");
  if (!header?.startsWith("Bearer ")) return c.json({ error: "Missing or invalid authorization header" }, 401);
  const r = await resolvePosToken(c, header.slice(7));
  if ("res" in r) return r.res;
  c.set("user", r.user);
  c.set("userId", r.user.id);
  c.set("pos", r.pos);
  await next();
});

/** The POS context of the request (throws if `posAuth` did not run). */
export function getPos(c: Context<AuthEnv>): PosContext {
  const pos = c.get("pos");
  if (!pos) throw new Error("getPos: request is not POS-authenticated");
  return pos;
}

/**
 * Gate by staff role AND permission. The owner (no staff unlocked) always passes. For a staff member the request is looked
 * up in lib/pos-permissions.ts: a mapped request passes iff they effectively hold its permission (their role's default
 * unless the owner overrode it); "any staff" requests pass; "owner only" requests (and a gate that lists no role) never;
 * a request the map does not know falls back to today's check: the role must be listed. Mapping from safwanPos:
 * ADMIN -> ("manager"), CASHIER -> ("cashier"), PHONE_REPAIR -> ("repair"); list several to allow several.
 */
export function requirePosRole(...roles: PosStaffRole[]) {
  const mw = createMiddleware<AuthEnv>(async (c, next) => {
    const pos = c.get("pos");
    if (!pos) return c.json({ error: "Missing or invalid authorization header" }, 401);
    const d = decideRequest(pos.staff, roles, c.req.method, c.req.path, env.BASE_PATH);
    if (!d.allowed) {
      return c.json(
        { error: `Access denied. Required: owner or ${roles.join(" | ")}`, code: "pos_role_denied", ...(d.permission ? { permission: d.permission } : {}) },
        403
      );
    }
    await next();
  });
  (mw as any).posRoles = roles;
  return mw;
}
