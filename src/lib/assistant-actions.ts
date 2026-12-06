// Dashboard assistant write actions ("proposals").
//
// The assistant model can call write tools, but only ever as a DRY RUN: the
// preview becomes a proposal stored in that tool-result row and shown in the
// chat as a card. Nothing changes until the staff member presses Confirm, which
// hits POST /assistant/threads/:id/actions/:callId (decideProposal below). That
// path re-checks the role and the kill switch, claims the row with a
// compare-and-set so a double click applies once, and applies through the same
// defineWriteTool confirm_token check MCP clients use (data changed since the
// preview → refused). The model never sees a way to confirm.
import { z } from "zod";
import { auditToolCallAwait } from "../mcp/audit";
import { toolAllowed, writesEnabled, type McpContext, type ToolDef } from "../mcp/registry";
import { RateLimiter } from "./mcp-util";

export type ProposalStatus = "pending" | "applying" | "applied" | "failed" | "cancelled";

export interface Proposal {
  status: ProposalStatus;
  tool: string;
  title: string;
  /** Validated tool inputs, without reason/confirm/confirm_token. */
  args: Record<string, unknown>;
  reason: string;
  destructive: boolean;
  /** The dry-run result minus dry_run/confirm_token/next: usually { current, would, side_effects }. */
  preview: Record<string, unknown>;
  confirm_token: string;
  /** Set once applied: what the tool returned (shortened). */
  result?: Record<string, unknown> | null;
  /** Set when applying failed. */
  error?: string | null;
  decided_at?: string | null;
}

/** What the tool-result row holds (and what the model reads back). */
export interface StoredProposal {
  proposal: Proposal;
  note: string;
}

/** The client-facing view (no confirm_token, no raw args). */
export interface PublicAction {
  id: string;
  tool: string;
  title: string;
  status: ProposalStatus;
  reason: string;
  destructive: boolean;
  preview: Record<string, unknown>;
  result: Record<string, unknown> | null;
  error: string | null;
}

export const MAX_PROPOSALS_PER_TURN = 10;
export const MAX_PROPOSAL_CHARS = 12_000;
const MAX_RESULT_CHARS = 4_000;
const APPLY_TIMEOUT_MS = 20_000;

const NOTE: Record<ProposalStatus, string> = {
  pending:
    "Nothing has changed yet. This is shown to the staff member as a confirmation card; it applies only if they press Confirm. Do not say it is done.",
  applying: "The staff member pressed Confirm; it is being applied.",
  applied: "The staff member confirmed this and it WAS applied.",
  failed: "The staff member confirmed this but applying it FAILED (see error); nothing was changed by this attempt.",
  cancelled: "The staff member cancelled this proposal. Nothing was changed.",
};

const RESERVED = ["dry_run", "confirm_token", "next", "reason", "confirm"];

export function makeProposal(
  def: Pick<ToolDef, "name" | "title" | "write">,
  args: Record<string, unknown>,
  dryRun: Record<string, unknown>
): StoredProposal {
  const token = dryRun.confirm_token;
  if (typeof token !== "string" || !token) throw new Error("dry run returned no confirm_token");
  const toolArgs = Object.fromEntries(Object.entries(args).filter(([k]) => !["reason", "confirm", "confirm_token"].includes(k)));
  const preview = Object.fromEntries(Object.entries(dryRun).filter(([k]) => !RESERVED.includes(k)));
  return {
    proposal: {
      status: "pending",
      tool: def.name,
      title: def.title,
      args: toolArgs,
      reason: typeof args.reason === "string" ? args.reason : "",
      destructive: def.write?.destructive ?? false,
      preview,
      confirm_token: token,
    },
    note: NOTE.pending,
  };
}

const proposalSchema = z.object({
  proposal: z.object({
    status: z.enum(["pending", "applying", "applied", "failed", "cancelled"]),
    tool: z.string(),
    title: z.string(),
    args: z.record(z.string(), z.unknown()),
    reason: z.string(),
    destructive: z.boolean(),
    preview: z.record(z.string(), z.unknown()),
    confirm_token: z.string(),
    result: z.record(z.string(), z.unknown()).nullish(),
    error: z.string().nullish(),
    decided_at: z.string().nullish(),
  }),
  note: z.string(),
});

/** A tool-result row's content → its proposal, or null when it is an ordinary tool result. */
export function parseProposal(content: string | null | undefined): StoredProposal | null {
  if (!content || !content.startsWith('{"proposal"')) return null;
  try {
    const r = proposalSchema.safeParse(JSON.parse(content));
    return r.success ? (r.data as StoredProposal) : null;
  } catch {
    return null;
  }
}

export function publicAction(id: string, p: Proposal): PublicAction {
  return {
    id,
    tool: p.tool,
    title: p.title,
    status: p.status,
    reason: p.reason,
    destructive: p.destructive,
    preview: p.preview,
    result: p.result ?? null,
    error: p.error ?? null,
  };
}

function withStatus(sp: StoredProposal, status: ProposalStatus, extra: Partial<Proposal> = {}): StoredProposal {
  return { proposal: { ...sp.proposal, ...extra, status }, note: NOTE[status] };
}

function shortResult(data: Record<string, unknown>): Record<string, unknown> {
  const json = JSON.stringify(data);
  if (json.length <= MAX_RESULT_CHARS) return data;
  return { applied: true, note: `result shortened (${json.length} chars)` };
}

// ─── Confirm / cancel ───────────────────────────────────────────────────────

/** The tool-result row behind a proposal (service-role DB in production, a fake in tests). */
export interface ProposalStore {
  load(threadId: string, toolCallId: string): Promise<{ id: number; content: string } | null>;
  /** Replace the content only if it is still `expected`; true when this call won. */
  swap(id: number, expected: string, next: string): Promise<boolean>;
}

export type DecideError =
  | { code: "not_found"; status: 404 }
  | { code: "already_decided"; status: 409; action: PublicAction }
  | { code: "writes_disabled"; status: 403 }
  | { code: "forbidden"; status: 403 }
  | { code: "rate_limited"; status: 429 };

export type DecideResult = { ok: true; action: PublicAction } | ({ ok: false } & DecideError);

// Same budget as MCP applied writes: per instance (in-memory).
const applyLimiter = new RateLimiter(10, 60_000);

export async function decideProposal(p: {
  ctx: McpContext;
  threadId: string;
  toolCallId: string;
  decision: "confirm" | "cancel";
  store: ProposalStore;
  tools: readonly ToolDef<any>[];
  env?: Record<string, string | undefined>;
  audit?: typeof auditToolCallAwait;
  limiter?: Pick<RateLimiter, "take">;
  now?: () => Date;
}): Promise<DecideResult> {
  const now = () => (p.now ? p.now() : new Date()).toISOString();
  const row = await p.store.load(p.threadId, p.toolCallId);
  const sp = row ? parseProposal(row.content) : null;
  if (!row || !sp) return { ok: false, code: "not_found", status: 404 };
  const view = (s: StoredProposal) => publicAction(p.toolCallId, s.proposal);
  if (sp.proposal.status !== "pending") return { ok: false, code: "already_decided", status: 409, action: view(sp) };

  if (p.decision === "cancel") {
    const next = withStatus(sp, "cancelled", { decided_at: now() });
    if (!(await p.store.swap(row.id, row.content, JSON.stringify(next)))) return lost(p, view);
    return { ok: true, action: view(next) };
  }

  if (!writesEnabled(p.env)) return { ok: false, code: "writes_disabled", status: 403 };
  const def = p.tools.find((t) => t.name === sp.proposal.tool);
  if (!def?.write || !toolAllowed(def, p.ctx.staffRole)) return { ok: false, code: "forbidden", status: 403 };
  if (!(p.limiter ?? applyLimiter).take(`assistant-apply:${p.ctx.user.id}`)) return { ok: false, code: "rate_limited", status: 429 };

  // Claim it: of two concurrent confirms only one gets past this swap.
  const claimed = withStatus(sp, "applying");
  const claimedJson = JSON.stringify(claimed);
  if (!(await p.store.swap(row.id, row.content, claimedJson))) return lost(p, view);

  const args = { ...sp.proposal.args, reason: sp.proposal.reason, confirm: true, confirm_token: sp.proposal.confirm_token };
  const started = performance.now();
  let final: StoredProposal;
  let ok = false;
  let error: string | undefined;
  let rowCount: number | undefined;
  try {
    const parsed = z.object(def.input).parse(args);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const res = await Promise.race([
      def.handler(parsed, p.ctx),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Timed out after ${APPLY_TIMEOUT_MS / 1000}s; check whether it was applied before retrying.`)), APPLY_TIMEOUT_MS);
      }),
    ]).finally(() => clearTimeout(timer));
    ok = true;
    rowCount = res.rowCount;
    final = withStatus(sp, "applied", { result: shortResult(res.data), decided_at: now() });
  } catch (err) {
    error = err instanceof Error ? err.message : String(err);
    final = withStatus(sp, "failed", { error: error.slice(0, 500), decided_at: now() });
  }
  await (p.audit ?? auditToolCallAwait)(p.ctx, {
    tool: def.name,
    args,
    ok,
    error,
    rowCount,
    durationMs: performance.now() - started,
    source: "assistant",
  });
  await p.store.swap(row.id, claimedJson, JSON.stringify(final));
  return { ok: true, action: view(final) };
}

/** Lost a compare-and-set race: report the row's current state. */
async function lost(
  p: { store: ProposalStore; threadId: string; toolCallId: string },
  view: (s: StoredProposal) => PublicAction
): Promise<DecideResult> {
  const again = await p.store.load(p.threadId, p.toolCallId);
  const sp = again ? parseProposal(again.content) : null;
  return sp ? { ok: false, code: "already_decided", status: 409, action: view(sp) } : { ok: false, code: "not_found", status: 404 };
}
