// Blink POS offline sync — pure rules (routes/pos/sync). No I/O here: the DB side is pos-sync-store.ts.
import type { PosStaffRole } from "./pos-auth";
import type { Permissions } from "./pos-permissions";

/** Operations per push request. */
export const SYNC_MAX_OPS = 50;
/** A "processing" row older than this was abandoned by a crashed request and may be taken over. */
export const PROCESSING_STALE_MS = 60_000;
/** The next pull starts this long before the previous one began, so a row committed meanwhile is not missed. */
export const PULL_OVERLAP_MS = 5_000;
/** A till clock within this distance of the server's is trusted as it is. */
const CLOCK_TOLERANCE_MS = 2 * 60_000;

export interface SyncOp {
  op_id: string;
  seq: number;
  kind: string;
  occurred_at: string;
  payload?: unknown;
  /** Who was unlocked on the till when it happened (null = the owner). Absent on stage 0 tills. */
  staff_id?: string | null;
  /** How many times the till already sent this operation (absent on older tills = 0). */
  attempts?: number;
  /** op_ids this operation needs: if one of them was refused, this one is refused with it. */
  needs?: string[];
}

/** A handler that THROWS this many times for one operation is given up on: it is recorded as rejected. */
export const MAX_HANDLER_ATTEMPTS = 10;

/** Thrown by a handler when the till's session itself is over (not a passing fault): runOps stops, releases the claim and re-throws it, so the push answers 401 `session_ended` like any other call on a dead session. */
export class SessionEndedError extends Error {
  constructor() {
    super("POS session ended");
    this.name = "SessionEndedError";
  }
}

/**
 * Thrown by a handler for a PASSING condition that is not the operation's fault (a refreshable token, a till that is busy, a rate
 * limit): runOps releases the claim and answers `retry`, like any thrown error, but it does NOT count towards MAX_HANDLER_ATTEMPTS
 * (an op can never become handler_failed because of it). Genuine faults (5xx, thrown errors, timeouts) keep counting.
 */
export class TransientDeferral extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TransientDeferral";
  }
}

export interface OpIssue {
  kind: string;
  severity: "info" | "review" | "rejected";
  details: Record<string, unknown>;
}

/** What a handler decides. `rejected` is final: the till must not send the operation again. */
export interface OpOutcome {
  status: "applied" | "review" | "rejected";
  result?: unknown;
  error?: string;
  code?: string;
  issues?: OpIssue[];
}

/** What the till gets back per operation. `retry` = nothing was recorded, send it again later. */
export interface OpResult {
  op_id: string;
  status: OpOutcome["status"] | "retry";
  duplicate: boolean;
  result?: unknown;
  error?: string;
  code?: string;
}

/** Replays one POS API call in-process (see pos-sync-api-call.ts). Resolves with the HTTP status and parsed JSON body; THROWS when it cannot be asked at all. */
export type ApiCaller = (req: { method: string; path: string; body?: unknown; idempotencyKey?: string; author?: { staffId: string | null; role: PosStaffRole | null } }) => Promise<{ status: number; body: unknown }>;
/** What this till's earlier operations stored (status + `result`), by op_id. Only ops of the same store AND device are visible. */
export type OpResultsLookup = (opIds: string[]) => Promise<Record<string, { status: string; result?: unknown }>>;

export interface OpContext {
  /** Set by the push / rescue routes for the generic `api.call` kind. Absent in unit tests of other handlers. */
  callApi?: ApiCaller;
  opResults?: OpResultsLookup;
  /** Rescue uploads only: the uploading session's own staff/role. An `api.call` author never exceeds it (null role = the owner). */
  authorCap?: { staffId: string | null; staffRole: PosStaffRole | null; staffPermissions?: Permissions | null };
  storeId: string;
  deviceId: string;
  /** The staff member who made the operation (null = the owner, or a staff member deleted since). */
  staffId: string | null;
  staffRole: PosStaffRole | null;
  /** That staff member's current per-staff overrides (lib/pos-permissions.ts); absent / null = their role's defaults. */
  staffPermissions?: Permissions | null;
  actorUserId: string;
  opId: string;
  /** When it happened, corrected for a wrong till clock. */
  occurredAt: string;
}

/**
 * Applies one operation. Return an outcome for anything decided (including `rejected`);
 * THROW only for a failure worth retrying (database unreachable…).
 * A handler may be called twice for the same op_id after a crash: it must be safe to repeat
 * (stage 1 handlers key their rows on a client id).
 */
export type OpHandler = (ctx: OpContext, payload: unknown) => Promise<OpOutcome>;

export type ClaimResult = { state: "new" } | { state: "done"; outcome: OpOutcome } | { state: "busy" };

export interface RunDeps {
  handlers: Record<string, OpHandler>;
  ctx: Omit<OpContext, "opId" | "occurredAt" | "staffId" | "staffRole" | "staffPermissions">;
  serverNow: Date;
  deviceNow: string;
  /** Reserve the op_id. `done` = already recorded; `busy` = another request is on it. */
  claim(op: SyncOp, occurredAt: string, staffId: string | null): Promise<ClaimResult>;
  /** The op's author as this store knows them now. `undefined` = the op named nobody: use the session. */
  resolveStaff(staffId: string | null | undefined): Promise<{ staffId: string | null; staffRole: PosStaffRole | null; staffPermissions?: Permissions | null }>;
  finish(op: SyncOp, outcome: OpOutcome): Promise<void>;
  /** Undo a claim after a crash, so a retry starts clean. */
  release(op: SyncOp): Promise<void>;
  /** Earlier operations by id (only those named in `needs`). */
  statusOf(opIds: string[]): Promise<Record<string, KnownOp>>;
}

/** What the store knows about an earlier operation of this till (looked up by `needs`). */
export interface KnownOp {
  status: "applied" | "review" | "rejected" | "processing";
  kind: string;
  code?: string;
  error?: string;
  /** The root refusal this one belongs to (the op_id of the first refused operation of the chain). */
  group?: string;
}

/** The op_ids an operation needs, without itself and without repeats (a self-reference could never be satisfied). */
export function cleanNeeds(op: Pick<SyncOp, "op_id" | "needs">): string[] {
  return [...new Set(op.needs ?? [])].filter((id) => id !== op.op_id);
}

/**
 * The outcome for an operation that cannot run because a prerequisite was refused (or never arrived);
 * null when it may run; "wait" while a prerequisite is still being processed by another request.
 * The group is the root refusal's, so the review list shows the chain together.
 */
export function dependencyOutcome(op: SyncOp, known: Record<string, KnownOp>): OpOutcome | "wait" | null {
  for (const id of cleanNeeds(op)) {
    const k = known[id];
    if (!k) {
      // The prerequisite may simply not have arrived yet (the till sends in batches): ask again later, and only
      // give up once the till has tried as many times as it does for a failing handler.
      if ((op.attempts ?? 0) < MAX_HANDLER_ATTEMPTS) return "wait";
      return {
        status: "rejected",
        code: "depends_on_missing",
        error: "An earlier record this one needs never reached Blink.",
        result: { group: id },
        issues: [{ kind: "depends_on_rejected", severity: "rejected", details: { group: id, root_op_id: id, root_kind: null, op_kind: op.kind, own_kind: op.kind, reason: "missing" } }],
      };
    }
    if (k.status === "rejected") {
      const group = k.group ?? id;
      return {
        status: "rejected",
        code: "depends_on_rejected",
        error: "An earlier record this one needs was refused.",
        result: { group },
        issues: [{ kind: "depends_on_rejected", severity: "rejected", details: { group, root_op_id: id, root_kind: k.kind, root_code: k.code ?? null, root_error: k.error ?? null, op_kind: op.kind, own_kind: op.kind } }],
      };
    }
    if (k.status === "processing") return "wait";
  }
  return null;
}

/** The time an operation happened, shifted by how wrong the till clock is; never in the future. */
export function correctOccurredAt(occurredAt: string, deviceNow: string, serverNow: Date): string {
  const at = Date.parse(occurredAt);
  if (Number.isNaN(at)) return serverNow.toISOString();
  const device = Date.parse(deviceNow);
  const skew = Number.isNaN(device) ? 0 : serverNow.getTime() - device;
  const corrected = Math.abs(skew) < CLOCK_TOLERANCE_MS ? at : at + skew;
  return new Date(Math.min(corrected, serverNow.getTime())).toISOString();
}

export function pullCursor(startedAt: Date): string {
  return new Date(startedAt.getTime() - PULL_OVERLAP_MS).toISOString();
}

export interface OfflineLimits {
  warn_h: number;
  block_h: number;
}
const DEFAULT_LIMITS: OfflineLimits = { warn_h: 12, block_h: 72 };

/** Hours a till may stay offline (spec §7). Bad or inconsistent values fall back to 12 / 72. */
export function offlineLimits(e: { POS_OFFLINE_WARN_H?: string | number; POS_OFFLINE_BLOCK_H?: string | number }): OfflineLimits {
  const warn = e.POS_OFFLINE_WARN_H === undefined ? DEFAULT_LIMITS.warn_h : Number(e.POS_OFFLINE_WARN_H);
  const block = e.POS_OFFLINE_BLOCK_H === undefined ? DEFAULT_LIMITS.block_h : Number(e.POS_OFFLINE_BLOCK_H);
  const ok = Number.isFinite(warn) && Number.isFinite(block) && warn > 0 && block > warn;
  return ok ? { warn_h: warn, block_h: block } : { ...DEFAULT_LIMITS };
}

/** Bounds of the per-store offline limits (`stores.pos_settings.offline_warn_h` / `offline_block_h`), in whole hours. */
export const OFFLINE_LIMIT_BOUNDS = { warn_min: 1, block_max: 168 } as const;

/** Why a (warn, block) pair is not acceptable, or null when it is. Pure. */
export function offlineLimitsError(warn: unknown, block: unknown): string | null {
  if (!Number.isInteger(warn) || !Number.isInteger(block)) return "Warning and block hours must be whole numbers.";
  const w = warn as number;
  const b = block as number;
  if (w < OFFLINE_LIMIT_BOUNDS.warn_min || w > OFFLINE_LIMIT_BOUNDS.block_max - 1) {
    return `Warning hours must be between ${OFFLINE_LIMIT_BOUNDS.warn_min} and ${OFFLINE_LIMIT_BOUNDS.block_max - 1}.`;
  }
  if (b < OFFLINE_LIMIT_BOUNDS.warn_min + 1 || b > OFFLINE_LIMIT_BOUNDS.block_max) {
    return `Block hours must be between ${OFFLINE_LIMIT_BOUNDS.warn_min + 1} and ${OFFLINE_LIMIT_BOUNDS.block_max}.`;
  }
  if (b <= w) return "Block hours must be greater than warning hours.";
  return null;
}

/** The limits of one store: its own when `pos_settings` holds a valid pair, else the global default. Never throws. */
export function storeOfflineLimits(
  posSettings: unknown,
  e: { POS_OFFLINE_WARN_H?: string | number; POS_OFFLINE_BLOCK_H?: string | number }
): OfflineLimits {
  const own = ownOfflineLimits(posSettings);
  return own ?? offlineLimits(e);
}

/** The store's own valid pair, or null. */
export function ownOfflineLimits(posSettings: unknown): OfflineLimits | null {
  if (!posSettings || typeof posSettings !== "object" || Array.isArray(posSettings)) return null;
  const o = posSettings as Record<string, unknown>;
  const warn = o.offline_warn_h;
  const block = o.offline_block_h;
  return offlineLimitsError(warn, block) === null ? { warn_h: warn as number, block_h: block as number } : null;
}

const toResult = (op: SyncOp, o: OpOutcome, duplicate: boolean): OpResult => ({
  op_id: op.op_id,
  status: o.status,
  duplicate,
  ...(o.result !== undefined ? { result: o.result } : {}),
  ...(o.error ? { error: o.error } : {}),
  ...(o.code ? { code: o.code } : {}),
});

/**
 * Applies a till's operations strictly in its own order. Stops at the first one that cannot be
 * decided now (crash, or another request holds it) and marks it and the rest `retry`.
 */
/** A rejected outcome without a review item gets one, so the owner sees every operation the server refused. */
function withRefusalIssue(op: SyncOp, outcome: OpOutcome, occurredAt: string): OpOutcome {
  if (outcome.status !== "rejected") return outcome;
  if (outcome.issues?.length) {
    // A handler's own operation_refused item (with extra details) still says when it happened.
    return { ...outcome, issues: outcome.issues.map((i) => (i.kind === "operation_refused" && !("occurred_at" in i.details) ? { ...i, details: { ...i.details, occurred_at: occurredAt } } : i)) };
  }
  const issue: OpIssue = {
    kind: "operation_refused",
    severity: "rejected",
    details: { op_kind: op.kind, code: outcome.code ?? null, error: outcome.error ?? null, occurred_at: occurredAt },
  };
  return { ...outcome, issues: [issue] };
}

export async function runOps(ops: SyncOp[], deps: RunDeps): Promise<OpResult[]> {
  const sorted = [...ops].sort((a, b) => a.seq - b.seq);
  const results: OpResult[] = [];
  const retryFrom = (i: number) => {
    for (const rest of sorted.slice(i)) results.push({ op_id: rest.op_id, status: "retry", duplicate: false });
  };

  for (let i = 0; i < sorted.length; i++) {
    const op = sorted[i];
    const occurredAt = correctOccurredAt(op.occurred_at, deps.deviceNow, deps.serverNow);
    let who: { staffId: string | null; staffRole: PosStaffRole | null; staffPermissions?: Permissions | null };
    try {
      who = await deps.resolveStaff(op.staff_id);
    } catch (e) {
      console.error("[pos sync] staff lookup failed", op.op_id, e instanceof Error ? e.message : e);
      retryFrom(i);
      break;
    }
    let claim: ClaimResult;
    try {
      claim = await deps.claim(op, occurredAt, who.staffId);
    } catch (e) {
      console.error("[pos sync] claim failed", op.kind, op.op_id, e instanceof Error ? e.message : e);
      retryFrom(i);
      break;
    }
    if (claim.state === "done") {
      results.push(toResult(op, claim.outcome, true));
      continue;
    }
    if (claim.state === "busy") {
      retryFrom(i);
      break;
    }
    const needs = cleanNeeds(op);
    if (needs.length) {
      let blocked: OpOutcome | "wait" | null;
      try {
        blocked = dependencyOutcome(op, await deps.statusOf(needs));
      } catch (e) {
        console.error("[pos sync] dependency lookup failed", op.op_id, e instanceof Error ? e.message : e);
        blocked = "wait";
      }
      if (blocked === "wait") {
        try {
          await deps.release(op);
        } catch {
          /* the claim goes stale and is taken over */
        }
        retryFrom(i);
        break;
      }
      if (blocked) {
        try {
          await deps.finish(op, blocked);
        } catch (e) {
          console.error("[pos sync] finish failed", op.kind, op.op_id, e instanceof Error ? e.message : e);
          retryFrom(i);
          break;
        }
        results.push(toResult(op, blocked, false));
        continue;
      }
    }
    const handler = deps.handlers[op.kind];
    let outcome: OpOutcome;
    if (!handler) {
      outcome = { status: "rejected", code: "unknown_kind", error: `This server does not know "${op.kind}".` };
    } else {
      try {
        outcome = await handler({ ...deps.ctx, ...who, opId: op.op_id, occurredAt }, op.payload);
      } catch (e) {
        if (e instanceof SessionEndedError) {
          try {
            await deps.release(op);
          } catch (re) {
            console.error("[pos sync] release failed", op.op_id, re instanceof Error ? re.message : re);
          }
          throw e;
        }
        const message = e instanceof Error ? e.message : String(e);
        console.error("[pos sync] handler failed", op.kind, op.op_id, message);
        if (!(e instanceof TransientDeferral) && (op.attempts ?? 0) >= MAX_HANDLER_ATTEMPTS) {
          // Tried too many times: stop blocking the till's queue behind it and show it to the owner.
          outcome = { status: "rejected", code: "handler_failed", error: message.slice(0, 200) };
        } else {
          try {
            await deps.release(op);
          } catch (re) {
            console.error("[pos sync] release failed", op.op_id, re instanceof Error ? re.message : re);
          }
          retryFrom(i);
          break;
        }
      }
    }
    outcome = withRefusalIssue(op, outcome, occurredAt);
    try {
      await deps.finish(op, outcome);
    } catch (e) {
      // The handler already ran: keep the claim ("processing", taken over later; handlers are repeat-safe).
      console.error("[pos sync] finish failed", op.kind, op.op_id, e instanceof Error ? e.message : e);
      retryFrom(i);
      break;
    }
    results.push(toResult(op, outcome, false));
  }
  return results;
}
