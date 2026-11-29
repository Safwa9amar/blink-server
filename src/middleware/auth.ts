import { createMiddleware } from "hono/factory";
import type { Context } from "hono";
import { env } from "../config/env";
import { isAuthOutage } from "../lib/auth-outage";
import { rejectedTokenMessage } from "../lib/token-issuer";
import { supabaseAdmin } from "../lib/supabase";
import type { UserRole, UserRow } from "../types/database";
import type { PosContext } from "../lib/pos-auth";
import { runInPosStore } from "../lib/pos-scope";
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

/** The merchant order endpoints the POS reuses with its own token (/merchant/orders*). */
const POS_MERCHANT_ORDERS = /^\/merchant\/orders(\/|$)/;
const stripBase = (path: string) => (env.BASE_PATH && path.startsWith(env.BASE_PATH) ? path.slice(env.BASE_PATH.length) : path);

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
    if (!POS_MERCHANT_ORDERS.test(stripBase(c.req.path))) {
      return c.json({ error: "POS tokens only work on /pos and /merchant/orders", code: "pos_token_scope" }, 403);
    }
    const r = await resolvePosToken(c, token);
    if ("res" in r) return r.res;
    if (r.pos.staff?.role === "repair") {
      return c.json({ error: "Access denied for repair staff", code: "pos_role_denied" }, 403);
    }
    c.set("user", r.user);
    c.set("userId", r.user.id);
    c.set("pos", r.pos);
    return runInPosStore(r.pos.storeId, () => next());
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
    if (!roles.includes(user.role)) {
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
