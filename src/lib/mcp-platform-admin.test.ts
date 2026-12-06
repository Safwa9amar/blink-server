import assert from "node:assert/strict";
import { test } from "node:test";
import { z } from "zod";
import type { AiLogEntry } from "./ai-log";
import { publishProblems } from "./app-text-admin";
import type { CatalogRow, OverrideRow } from "./app-text";
import {
  assertCanRevokeToken,
  changeCounts,
  changesDigest,
  diffEntries,
  foldAuthState,
  problemMessage,
  redactAiLogEntry,
  redactAiText,
  sampleChanges,
  summarizeAiLogs,
  tokenStatus,
} from "./mcp-platform-admin";
import { toolsForRole, type StaffRole } from "../mcp/registry";
import { ALL_TOOLS, READ_TOOLS } from "../mcp/tools";
import { PLATFORM_ADMIN_TOOLS } from "../mcp/tools/platform-admin";
import { buildAssistantTools } from "./assistant";

const names = (role: StaffRole) => toolsForRole(ALL_TOOLS, role).map((t) => t.name);
const tool = (n: string) => PLATFORM_ADMIN_TOOLS.find((t) => t.name === n)!;

test("platform-admin tools: registered, unique, short, writes explicit", () => {
  const seen = new Set<string>();
  for (const t of PLATFORM_ADMIN_TOOLS) {
    assert.ok(!seen.has(t.name), t.name);
    seen.add(t.name);
    assert.ok(ALL_TOOLS.includes(t), t.name);
    assert.ok(t.description.length <= (t.write ? 300 : 300), `${t.name} ${t.description.length}`);
    if (t.write) {
      assert.ok(t.description.length - " Dry-run unless confirm=true.".length <= 270, `${t.name} write desc`);
      assert.ok(t.roles && t.roles.length > 0, t.name);
    }
  }
  for (const n of ["publish_app_text", "restore_app_text_release"]) assert.equal(tool(n).write.destructive, true, n);
  for (const t of PLATFORM_ADMIN_TOOLS) assert.ok(!/token_hash|create_mcp|grant|staff_role/i.test(t.name), t.name);
});

test("platform-admin tools: role gates", () => {
  const hr = names("hr_admin");
  for (const n of ["search_app_text", "publish_app_text", "ai_usage_summary", "staff_mfa_status", "set_alert_rule_enabled"]) {
    assert.ok(!hr.includes(n), n);
    assert.ok(names("super_admin").includes(n), n);
  }
  assert.ok(hr.includes("list_mcp_tokens") && hr.includes("revoke_mcp_token"));
  assert.ok(names("support_admin").includes("list_deep_links") && !names("ops_admin").includes("list_deep_links"));
  assert.ok(buildAssistantTools("hr_admin", READ_TOOLS).length < 15);
  assert.ok(READ_TOOLS.every((t) => !t.write));
});

test("platform-admin tools: input validation", () => {
  const parse = (n: string, v: unknown) => z.object(tool(n).input as z.ZodRawShape).safeParse(v);
  assert.ok(!parse("set_app_text_draft", { key: "a.b", lang: "xx", value: "x", reason: "because" }).success);
  assert.ok(parse("set_app_text_draft", { key: "a.b", lang: "fr", value: "x", reason: "because" }).success);
  assert.ok(!parse("revoke_mcp_token", { token_id: "nope", reason: "because" }).success);
  assert.ok(!parse("set_alert_rule_enabled", { rule_id: "11111111-1111-4111-8111-111111111111", reason: "because" }).success);
});

test("redactAiText: secrets, emails and phones scrubbed, then cut to 300", () => {
  const out = redactAiText("mail bob@example.com call +213 555 12 34 56 key sk-abcdefghijklmnop Bearer abc.def.ghi blk_mcp_AAAA1111 on 2026-12-04")!;
  assert.ok(!/bob@|555|sk-abc|abc\.def|AAAA1111/.test(out), out);
  assert.match(out, /\[email\]/);
  assert.match(out, /\[phone\]/);
  assert.match(out, /2026-12-04/);
  const long = redactAiText("x".repeat(1000))!;
  assert.equal(long.length, 301);
  assert.equal(redactAiText(undefined), null);
});

const entry = (o: Partial<AiLogEntry>): AiLogEntry => ({ id: 1, ts: "2026-12-03T10:00:00.000Z", level: "info", kind: "reply", ...o });

test("redactAiLogEntry: allowlisted fields only, no user id", () => {
  const r = redactAiLogEntry(entry({ userId: "u1", userRole: "customer", message: "m".repeat(900), userMessage: "hi a@b.co", source: "support-bot" }));
  assert.ok(!("userId" in r) && !("user_id" in r));
  assert.equal(r.feature, "support-bot");
  assert.ok((r.error ?? "").length <= 301);
  assert.ok(!("prompt" in r), "prompt is off by default");
  const withPrompt = redactAiLogEntry(entry({ userMessage: "hi a@b.co" }), true);
  assert.equal(withPrompt.prompt, "hi [email]");
});

test("changesDigest: stable, order-independent, changes when any draft changes", () => {
  const a = { key: "a.x", lang: "en", updated_at: "2026-12-01T00:00:00Z" };
  const b = { key: "b.y", lang: "fr", updated_at: "2026-12-02T00:00:00Z" };
  assert.deepEqual(changesDigest([a, b]), changesDigest([b, a]));
  assert.equal(changesDigest([a, b]).total, 2);
  assert.notEqual(changesDigest([a, b]).changes_digest, changesDigest([a, { ...b, updated_at: "2026-12-03T00:00:00Z" }]).changes_digest);
  assert.notEqual(changesDigest([a, b]).changes_digest, changesDigest([a]).changes_digest);
});

test("summarizeAiLogs: by day, feature; error rate and latency over replies", () => {
  const logs = [
    entry({ id: 1, ts: "2026-12-02T10:00:00.000Z", source: "support-bot", tokens: { prompt: 10, completion: 5 }, latencyMs: 100 }),
    entry({ id: 2, ts: "2026-12-03T10:00:00.000Z", source: "support-bot", latencyMs: 300 }),
    entry({ id: 3, ts: "2026-12-03T11:00:00.000Z", source: "merchant-ai", kind: "rate_limit", level: "warn" }),
    entry({ id: 4, ts: "2026-12-03T12:00:00.000Z", source: "merchant-ai", kind: "error", latencyMs: 9000 }),
  ];
  const days = summarizeAiLogs(logs, "day");
  assert.deepEqual(days.map((d) => d.key), ["2026-12-03", "2026-12-02"]);
  assert.equal(days[0].calls, 3);
  assert.equal(days[0].errors, 2);
  assert.equal(days[0].limit_hits, 1);
  assert.equal(days[0].error_rate_pct, 66.7);
  assert.equal(days[0].avg_latency_ms, 300);
  const feats = summarizeAiLogs(logs, "feature");
  assert.equal(feats[0].calls, 2);
  assert.equal(feats.find((f) => f.key === "support-bot")!.prompt_tokens, 10);
});

test("tokenStatus + assertCanRevokeToken", () => {
  const now = Date.parse("2026-12-04T00:00:00Z");
  assert.equal(tokenStatus({ revoked_at: null, expires_at: null }, now), "active");
  assert.equal(tokenStatus({ revoked_at: null, expires_at: "2026-12-03T00:00:00Z" }, now), "expired");
  assert.equal(tokenStatus({ revoked_at: "2026-12-01T00:00:00Z", expires_at: null }, now), "revoked");

  const tok = { id: "t1", user_id: "me", revoked_at: null };
  const ok = { token: tok, actorId: "me", actorIsSuper: false, currentTokenId: "other" };
  assert.doesNotThrow(() => assertCanRevokeToken(ok));
  assert.throws(() => assertCanRevokeToken({ ...ok, currentTokenId: "t1" }), /connected with/);
  assert.throws(() => assertCanRevokeToken({ ...ok, token: { ...tok, user_id: "someone" } }), /not found/);
  assert.doesNotThrow(() => assertCanRevokeToken({ ...ok, token: { ...tok, user_id: "someone" }, actorIsSuper: true }));
  assert.throws(() => assertCanRevokeToken({ ...ok, token: null }), /not found/);
  assert.throws(() => assertCanRevokeToken({ ...ok, token: { ...tok, revoked_at: "2026-01-01" } }), /already revoked/);
});

test("foldAuthState: MFA and passkey state from events in any order", () => {
  const s = foldAuthState([
    { action: "mfa_removed", created_at: "2026-03-01T00:00:00Z" },
    { action: "mfa_enrolled", created_at: "2026-01-01T00:00:00Z" },
    { action: "passkey_added", created_at: "2026-01-02T00:00:00Z" },
    { action: "passkey_added", created_at: "2026-01-03T00:00:00Z" },
    { action: "passkey_removed", created_at: "2026-01-04T00:00:00Z" },
    { action: "password_changed", created_at: "2026-02-01T00:00:00Z" },
  ]);
  assert.deepEqual(s, { mfa_enrolled: false, passkeys: 1, last_password_change: "2026-02-01T00:00:00Z", last_auth_event: "2026-03-01T00:00:00Z" });
  assert.equal(foldAuthState([{ action: "passkeys_reset", created_at: "2026-01-01T00:00:00Z" }]).passkeys, 0);
  assert.equal(foldAuthState([]).mfa_enrolled, false);
});

test("publish preview helpers: counts, samples, rollback diff, problems", () => {
  const changes = [
    { key: "a", lang: "en", before: "x".repeat(500), after: "y", reset: false, built_in: "b", problem: null },
    { key: "a", lang: "fr", before: "p", after: "q", reset: false, built_in: "b", problem: null },
    { key: "b", lang: "en", before: "p", after: "built", reset: true, built_in: "built", problem: null },
  ] as const;
  const c = changeCounts([...changes]);
  assert.deepEqual(c, { total: 3, keys: 2, by_lang: { en: 2, fr: 1 }, resets: 1 });
  const sample = sampleChanges([...changes], 2);
  assert.equal(sample.length, 2);
  assert.equal(sample[0].before!.length, 201);

  const d = diffEntries(
    [{ key: "a", lang: "en", value: "1" }, { key: "gone", lang: "en", value: "g" }],
    [{ key: "a", lang: "en", value: "2" }, { key: "new", lang: "ar", value: "n" }]
  );
  assert.deepEqual(d.map((x) => [x.key, x.lang, x.before, x.after]), [
    ["a", "en", "1", "2"],
    ["gone", "en", "g", "(built-in)"],
    ["new", "ar", "(built-in)", "n"],
  ]);

  const row = (key: string, en: string, removed: string | null = null): CatalogRow => ({ key, removed_at: removed, en, ar: en, fr: en, ch: en });
  const ov = (key: string, value: string): OverrideRow => ({ key, lang: "en", value, base_value: "Hi {{n}}", updated_at: "t", updated_by: null });
  const probs = publishProblems([row("k", "Hi {{n}}"), row("r", "Hi", "2026-01-01")], [ov("k", "Hi"), ov("r", "whatever"), ov("k2", "x")]);
  assert.deepEqual(probs.map((p) => [p.key, p.problem.code]), [["k", "placeholders"], ["k2", "unknown_key"]]);
  assert.match(problemMessage(probs[0].problem), /missing \{\{n\}\}/);
  assert.match(problemMessage({ code: "blank" }), /blank/);
});
