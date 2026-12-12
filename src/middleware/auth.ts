import { createMiddleware } from "hono/factory";
import type { Context } from "hono";
import { env } from "../config/env";
import { isAuthOutage } from "../lib/auth-outage";
import { rejectedTokenMessage } from "../lib/token-issuer";
import { supabaseAdmin } from "../lib/supabase";
import type { UserRole, UserRow } from "../types/database";
import { isOwnerWideRead, posMerchantAccess, type PosContext } from "../lib/pos-auth";
import { runInPosStore } from "../lib/pos-scope";
import { merchantAccessAllowed } from "../lib/pos-permissions";
import { resolvePosToken } from "./pos-auth";

export type AuthEnv = {
  Variables: {
    user: UserRow;
    userId: string;
    /** Set only for POS tokens (posAuth, or `auth` on /merchant/orders*). Use getPos(c) in /pos routes. */
    pos?: PosContext;
  };
};

/** `typ: "pos"` in the (unverified) JWT payload — only decides which verifier runs. */
function isPosToken(token: string): boolean {
  try {
    const payload = JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString("utf8"));
    return payload?.typ === "pos";
  } catch {
    return false;
  }
}


// Verify Supabase JWT and attach user to context
export const auth = createMiddleware<AuthEnv>(async (c, next) => {
  const header = c.req.header("Authorization");
  if (!header?.startsWith("Bearer ")) {
    return c.json({ error: "Missing or invalid authorization header" }, 401);
  }

  const token = header.slice(7);

  // A POS token is accepted on the merchant order endpoints only, limited to
  // the token's store (lib/pos-scope.ts). Everything else is untouched.
  if (isPosToken(token)) {
    const access = posMerchantAccess(c.req.method, c.req.path, env.BASE_PATH);
    if (!access) {
      return c.json({ error: "This endpoint is not available to Blink POS", code: "pos_token_scope" }, 403);
    }
    const r = await resolvePosToken(c, token);
    if ("res" in r) return r.res;
    // orders <-> online_orders, manage <-> online_manage, account = the owner only (lib/pos-permissions.ts).
    const verdict = merchantAccessAllowed(r.pos.staff, access);
    if (!verdict.allowed) {
      return c.json({ error: "Access denied for this till role", code: "pos_role_denied", ...(verdict.permission ? { permission: verdict.permission } : {}) }, 403);
    }
    c.set("user", r.user);
    c.set("userId", r.user.id);
    c.set("pos", r.pos);
    // Account-level calls and the owner's "All stores" reads span every store of
    // the merchant; everything else is limited to the session's store.
    const accountWide = access === "account" || (!r.pos.staff && isOwnerWideRead(c.req.method, c.req.path, env.BASE_PATH));
    return accountWide ? next() : runInPosStore(r.pos.storeId, () => next());
  }

  let result = await supabaseAdmin.auth.getUser(token);
  // One retry: a network blip reaching Supabase Auth is common in dev.
  if (isAuthOutage(result.error)) result = await supabaseAdmin.auth.getUser(token);
  const {
    data: { user: supaUser },
    error,
  } = result;

  // 503, not 401: the app signs the user out on a 401 (expired session).
  if (isAuthOutage(error)) {
    return c.json({ error: "Authentication service unavailable, please retry" }, 503);
  }
  if (error || !supaUser) {
    return c.json({ error: rejectedTokenMessage(token, env.SUPABASE_URL) }, 401);
  }

  // Fetch app user profile
  const { data: appUser, error: profileError } = await supabaseAdmin
    .from("users")
    .select("*")
    .eq("id", supaUser.id)
    .single();

  if (!appUser) {
    // No row (PGRST116) is a real 404; anything else is the database
    // being unreachable for a moment.
    return profileError && profileError.code !== "PGRST116"
      ? c.json({ error: "Service temporarily unavailable, please retry" }, 503)
      : c.json({ error: "User profile not found" }, 404);
  }

  c.set("user", appUser as UserRow);
  c.set("userId", supaUser.id);
  await next();
});

// Role guard — restrict access to specific roles
export function requireRole(...roles: UserRole[]) {
  return createMiddleware<AuthEnv>(async (c, next) => {
    const user = c.get("user");
    // A Blink POS token was checked as merchant + active store; the owner's ACTIVE app role may be anything.
    const role: UserRole = c.get("pos") ? "merchant" : user.role;
    if (!roles.includes(role)) {
      return c.json(
        { error: `Access denied. Required role: ${roles.join(" | ")}` },
        403
      );
    }
    await next();
  });
}

// Staff guard — restrict to console/ERP operators (non-null staff_role).
// Unlike the dashboard, the server has NO dev fallback: the user's
// users.staff_role must actually be set (see migration 00021).
export function requireStaff() {
  return createMiddleware<AuthEnv>(async (c, next) => {
    const user = c.get("user");
    const staff = user.staff_role;
    if (!staff) {
      return c.json({ error: "Access denied. Staff only." }, 403);
    }
    await next();
  });
}
