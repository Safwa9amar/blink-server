// Trusted in-process replay of an offline `api.call` (see pos-sync-api-call.ts).
//
// A queued call is replayed through the real app with the push request's token. That token's session may be LOCKED, or have a
// lower-role staff member unlocked, by the time the queue syncs: the call was authorised when the OP'S AUTHOR made it, so it must
// be authorised as the author, not as whoever happens to be unlocked now.
//
// How it is kept safe:
//   * a random per-process secret, generated at start-up, never logged, never sent anywhere but into this process's own
//     `app.request(...)` call. Two more headers carry the author's resolved role / staff id.
//   * the OUTERMOST middleware (`replayGate`, first in src/app.ts) checks the secret with a constant-time comparison. Only on a
//     match is the request marked trusted (a WeakMap keyed on the Request object, never a header or a context variable a client
//     could influence); the three headers are then deleted. A request from the network can never carry a valid secret, so its
//     headers are ignored (and removed). Everything downstream asks `replayOf(c)`, never the headers.
//   * what a trusted mark changes: the till-lock refusal (423) is skipped and the principal's staff is the author (role checks and
//     attribution). Authentication (valid token, live session, same store, stale-token check) and store scoping are untouched.
//   * it also lets `Idempotency-Key` through (a client-supplied key on a direct online call is ignored).
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { createMiddleware } from "hono/factory";
import type { Context } from "hono";
import type { PosStaffRole } from "./pos-auth";
import type { Permissions } from "./pos-permissions";

export const REPLAY_SECRET_HEADER = "x-pos-replay-secret";
export const REPLAY_ROLE_HEADER = "x-pos-replay-role";
export const REPLAY_STAFF_HEADER = "x-pos-replay-staff";
const HEADERS = [REPLAY_SECRET_HEADER, REPLAY_ROLE_HEADER, REPLAY_STAFF_HEADER];

/** Never exported as a value to log; only `replayHeaders` hands it to the in-process caller. */
const SECRET = randomBytes(32).toString("hex");
const SECRET_DIGEST = createHash("sha256").update(SECRET).digest();

/** Constant-time comparison (both sides hashed first so the length never leaks). */
export function secretMatches(given: string | null | undefined, digest: Buffer = SECRET_DIGEST): boolean {
  if (typeof given !== "string" || given.length === 0 || given.length > 256) return false;
  return timingSafeEqual(createHash("sha256").update(given).digest(), digest);
}

/** The op's author as runOps resolved it: `role: null` = the owner. A staff role always comes with its staff id. */
export interface ReplayAuthor {
  staffId: string | null;
  role: PosStaffRole | null;
}

const ROLES = new Set<string>(["manager", "cashier", "repair"]);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The headers the in-process caller adds. */
export function replayHeaders(author: ReplayAuthor): Record<string, string> {
  return { [REPLAY_SECRET_HEADER]: SECRET, [REPLAY_ROLE_HEADER]: author.role ?? "owner", [REPLAY_STAFF_HEADER]: author.staffId ?? "" };
}

/** Parses the author headers; null when malformed (a staff role without a staff id, an unknown role...). */
export function parseAuthor(role: string | null | undefined, staff: string | null | undefined): ReplayAuthor | null {
  if (role === "owner" && !staff) return { staffId: null, role: null };
  if (role && ROLES.has(role) && staff && UUID.test(staff)) return { staffId: staff.toLowerCase(), role: role as PosStaffRole };
  return null;
}

const trusted = new WeakMap<object, ReplayAuthor>();

/** The author of a trusted in-process replay, or undefined for every other request. */
export const replayOf = (c: Pick<Context, "req">): ReplayAuthor | undefined => trusted.get(c.req.raw);

/** Test seam: the gate's logic on a bare Request. */
export function markReplay(req: Request, digest?: Buffer): ReplayAuthor | undefined {
  const ok = secretMatches(req.headers.get(REPLAY_SECRET_HEADER), digest);
  const author = ok ? parseAuthor(req.headers.get(REPLAY_ROLE_HEADER), req.headers.get(REPLAY_STAFF_HEADER)) : null;
  if (author) trusted.set(req, author);
  // Whatever the outcome, the headers are not left for anything downstream to read.
  for (const h of HEADERS) {
    try {
      req.headers.delete(h);
    } catch {
      /* immutable headers: replayOf() is the only reader anyway */
    }
  }
  return author ?? undefined;
}

/** MUST be the first middleware of the app. */
export const replayGate = createMiddleware(async (c, next) => {
  markReplay(c.req.raw);
  await next();
});

/** The staff object a trusted replay's principal carries (null = owner). `name` is only for display. */
export function replayStaff(
  author: ReplayAuthor,
  info: string | { name: string; title?: string | null; permissions?: Permissions | null } = ""
): { id: string; role: PosStaffRole; name: string; title?: string | null; permissions?: Permissions | null } | null {
  if (!(author.role && author.staffId)) return null;
  const i = typeof info === "string" ? { name: info } : info;
  // `permissions` are the author's CURRENT ones (read at replay time); none = the role's defaults.
  return { id: author.staffId, role: author.role, name: i.name, ...(i.title ? { title: i.title } : {}), ...(i.permissions ? { permissions: i.permissions } : {}) };
}

/** An `Idempotency-Key` header counts only on a trusted in-process replay; a client's own is ignored. */
export function trustedIdempotencyHeader(c: Pick<Context, "req">): string | undefined {
  return replayOf(c) ? c.req.header("Idempotency-Key") : undefined;
}
