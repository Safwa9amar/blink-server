// Pure helpers (and the few small DB writes) behind src/mcp/tools/platform-admin.ts:
// AI-log redaction + rollups, MCP-token status/revoke rules, staff MFA state, app-text
// publish previews. No secrets or contact details ever leave through these.
import { createHash } from "node:crypto";
import type { AiLogEntry } from "./ai-log";
import { algiersDate } from "./blink-cash-summary";
import type { TextChange, TextProblem } from "./app-text";
import { supabaseAdmin } from "./supabase";

export const AI_TEXT_MAX = 300;

/** Cut to `max` chars with an ellipsis. */
export function cutText(s: unknown, max = AI_TEXT_MAX): string | null {
  if (typeof s !== "string") return null;
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

/** Prompts/responses may hold user data: scrub secrets, emails and phone numbers, then truncate. */
export function redactAiText(s: unknown, max = AI_TEXT_MAX): string | null {
  if (typeof s !== "string") return null;
  const scrubbed = s
    .replace(/blk_mcp_[A-Za-z0-9_-]+/g, "[token]")
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [token]")
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*/g, "[jwt]")
    .replace(/\b(?:sk|pk|rk|key)[-_][A-Za-z0-9_-]{12,}/gi, "[key]")
    .replace(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g, "[email]")
    .replace(/\+?\d[\d\s().-]{7,}\d/g, (m) => (m.replace(/\D/g, "").length >= 9 ? "[phone]" : m));
  return cutText(scrubbed, max);
}

/** Best-effort scrub only: the prompt is end-user text, so it is left out unless `includePrompt` is set. */
export function redactAiLogEntry(e: AiLogEntry, includePrompt = false) {
  return {
    id: e.id,
    ts: e.ts,
    kind: e.kind,
    level: e.level,
    feature: e.source ?? null,
    provider: e.provider ?? null,
    model: e.model ?? null,
    status_code: e.statusCode ?? null,
    locale: e.locale ?? null,
    kb_mode: e.kbMode ?? null,
    tokens: e.tokens ?? null,
    latency_ms: e.latencyMs ?? null,
    conversation_id: e.conversationId ?? null,
    error: redactAiText(e.message),
    ...(includePrompt ? { prompt: redactAiText(e.userMessage) } : {}),
  };
}

export type AiGroupBy = "day" | "feature" | "model" | "provider";

const LIMIT_KINDS = new Set(["rate_limit", "quota"]);

/** Rollup of buffered AI calls by Algiers day / feature (call-site tag) / model / provider, newest group first. */
export function summarizeAiLogs(entries: AiLogEntry[], groupBy: AiGroupBy) {
  type Acc = { calls: number; errors: number; limitHits: number; prompt: number; completion: number; latMs: number; latN: number };
  const groups = new Map<string, Acc>();
  for (const e of entries) {
    const key =
      groupBy === "day"
        ? algiersDate(e.ts)
        : groupBy === "feature"
          ? (e.source ?? "unknown")
          : groupBy === "model"
            ? (e.model ?? "unknown")
            : (e.provider ?? "unknown");
    const g = groups.get(key) ?? { calls: 0, errors: 0, limitHits: 0, prompt: 0, completion: 0, latMs: 0, latN: 0 };
    g.calls++;
    if (e.kind !== "reply") g.errors++;
    if (LIMIT_KINDS.has(e.kind)) g.limitHits++;
    g.prompt += e.tokens?.prompt ?? 0;
    g.completion += e.tokens?.completion ?? 0;
    if (e.kind === "reply" && typeof e.latencyMs === "number") {
      g.latMs += e.latencyMs;
      g.latN++;
    }
    groups.set(key, g);
  }
  const rows = [...groups.entries()].map(([key, g]) => ({
    key,
    calls: g.calls,
    errors: g.errors,
    limit_hits: g.limitHits,
    error_rate_pct: g.calls ? Math.round((g.errors / g.calls) * 1000) / 10 : 0,
    prompt_tokens: g.prompt,
    completion_tokens: g.completion,
    avg_latency_ms: g.latN ? Math.round(g.latMs / g.latN) : null,
  }));
  rows.sort((a, b) => (groupBy === "day" ? (a.key < b.key ? 1 : -1) : b.calls - a.calls));
  return rows;
}

// ───────────────────────── MCP tokens ─────────────────────────

export type TokenStatus = "active" | "revoked" | "expired";

export function tokenStatus(row: { revoked_at: string | null; expires_at: string | null }, now = Date.now()): TokenStatus {
  if (row.revoked_at) return "revoked";
  if (row.expires_at && Date.parse(row.expires_at) <= now) return "expired";
  return "active";
}

/** Throws a short human message when `actor` may not (or need not) revoke this token. */
export function assertCanRevokeToken(input: {
  token: { id: string; user_id: string; revoked_at: string | null } | null;
  actorId: string;
  actorIsSuper: boolean;
  currentTokenId: string | null;
}): void {
  const { token, actorId, actorIsSuper, currentTokenId } = input;
  // Same answer for "missing" and "someone else's" so a non-super caller can't probe ids.
  if (!token || (!actorIsSuper && token.user_id !== actorId)) throw new Error("Token not found.");
  if (currentTokenId && token.id === currentTokenId) {
    throw new Error("This is the token you are connected with; revoke it from the dashboard instead.");
  }
  if (token.revoked_at) throw new Error("Token is already revoked.");
}

// ───────────────────────── staff auth state ─────────────────────────

export const AUTH_ACTIONS = [
  "password_reset",
  "password_changed",
  "password_recovered",
  "reset_email_sent",
  "mfa_enrolled",
  "mfa_removed",
  "mfa_reset",
  "passkey_added",
  "passkey_removed",
  "passkeys_reset",
] as const;
export type AuthAction = (typeof AUTH_ACTIONS)[number];

export interface AuthEventLite {
  action: string;
  created_at: string;
}

/** Fold a member's audit events (any order) into what the log says is on their account now. */
export function foldAuthState(events: AuthEventLite[]) {
  const sorted = [...events].sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at));
  let mfa = false;
  let passkeys = 0;
  let lastPasswordChange: string | null = null;
  let lastEvent: string | null = null;
  for (const e of sorted) {
    switch (e.action) {
      case "mfa_enrolled": mfa = true; break;
      case "mfa_removed":
      case "mfa_reset": mfa = false; break;
      case "passkey_added": passkeys++; break;
      case "passkey_removed": passkeys = Math.max(0, passkeys - 1); break;
      case "passkeys_reset": passkeys = 0; break;
      case "password_changed":
      case "password_recovered":
      case "password_reset": lastPasswordChange = e.created_at; break;
    }
    lastEvent = e.created_at;
  }
  return { mfa_enrolled: mfa, passkeys, last_password_change: lastPasswordChange, last_auth_event: lastEvent };
}

// ───────────────────────── app text previews ─────────────────────────

export function sampleChanges(changes: TextChange[], n = 8) {
  return changes.slice(0, n).map((c) => ({
    key: c.key,
    lang: c.lang,
    before: cutText(c.before, 200),
    after: cutText(c.after, 200),
    reset_to_built_in: c.reset,
  }));
}

/** Short sha256 over every draft's key + lang + updated_at (sorted) plus the total, so an edit to ANY draft changes the dry-run. */
export function changesDigest(drafts: { key: string; lang: string; updated_at: string }[]) {
  const lines = drafts.map((d) => `${d.lang}\n${d.key}\n${d.updated_at}`).sort();
  const hash = createHash("sha256").update(lines.join("\n\n")).digest("hex").slice(0, 16);
  return { total: drafts.length, changes_digest: hash };
}

export function changeCounts(changes: TextChange[]) {
  const by_lang: Record<string, number> = {};
  for (const c of changes) by_lang[c.lang] = (by_lang[c.lang] ?? 0) + 1;
  return { total: changes.length, keys: new Set(changes.map((c) => c.key)).size, by_lang, resets: changes.filter((c) => c.reset).length };
}

/** Entries that differ between two sets of app-text entries (what restoring a release would change). */
export function diffEntries(
  live: { key: string; lang: string; value: string }[],
  target: { key: string; lang: string; value: string }[]
): TextChange[] {
  const id = (e: { key: string; lang: string }) => `${e.lang}\n${e.key}`;
  const liveBy = new Map(live.map((e) => [id(e), e.value]));
  const targetBy = new Map(target.map((e) => [id(e), e.value]));
  const out: TextChange[] = [];
  for (const [k, after] of targetBy) {
    const before = liveBy.get(k);
    if (before !== after) {
      const [lang, ...rest] = k.split("\n");
      out.push({ key: rest.join("\n"), lang: lang as TextChange["lang"], before: before ?? "(built-in)", after, reset: false, built_in: "", problem: null });
    }
  }
  for (const [k, before] of liveBy) {
    if (!targetBy.has(k)) {
      const [lang, ...rest] = k.split("\n");
      out.push({ key: rest.join("\n"), lang: lang as TextChange["lang"], before, after: "(built-in)", reset: true, built_in: "", problem: null });
    }
  }
  return out.sort((a, b) => a.key.localeCompare(b.key) || a.lang.localeCompare(b.lang));
}

// ───────────────────────── small writes ─────────────────────────

/** Revoke one MCP token (same update as the dashboard's revokeMcpToken). Returns false when nothing matched. */
export async function revokeStaffMcpToken(id: string): Promise<boolean> {
  const now = new Date().toISOString();
  const { data, error } = await supabaseAdmin
    .from("staff_mcp_tokens")
    .update({ revoked_at: now, updated_at: now })
    .eq("id", id)
    .is("revoked_at", null)
    .select("id");
  if (error) throw new Error(`Database error: ${error.message}`);
  return (data?.length ?? 0) > 0;
}

/** Enable/disable an alert rule (same update as the dashboard's toggleAlertRule). Returns false when no such rule. */
export async function setAlertRuleEnabled(id: string, enabled: boolean): Promise<boolean> {
  const { data, error } = await supabaseAdmin.from("alert_rules").update({ enabled }).eq("id", id).select("id");
  if (error) throw new Error(`Database error: ${error.message}`);
  return (data?.length ?? 0) > 0;
}

/** A short, human reason for an app-text rule violation (the dry-run error). */
export function problemMessage(p: TextProblem): string {
  switch (p.code) {
    case "unknown_key": return "No such text key.";
    case "removed_key": return "This key is no longer in the app.";
    case "no_built_in": return "This language has no built-in text for the key, so it cannot be overridden.";
    case "blank": return "The text cannot be blank.";
    case "too_long": return "The text is too long (max 2000 characters).";
    case "nesting": return "Nested translations ($t(...)) are not allowed.";
    case "placeholders": {
      const parts = [];
      if (p.missing?.length) parts.push(`missing {{${p.missing.join("}}, {{")}}}`);
      if (p.extra?.length) parts.push(`unexpected {{${p.extra.join("}}, {{")}}}`);
      return `Placeholders must match the built-in text${parts.length ? `: ${parts.join("; ")}` : " (stray braces)"}.`;
    }
  }
}
