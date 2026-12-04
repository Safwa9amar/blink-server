// App text releases, AI logs, staff access & auth audit, alert rules, deep links.
// Write tools reuse the exact code paths of the staff console (lib/app-text-admin.ts)
// and the dashboard actions (token revoke, alert toggle).
import { z } from "zod";
import { supabaseAdmin } from "../../lib/supabase";
import { dateRange, sanitizeSearch } from "../../lib/mcp-util";
import { APP_TEXT_LANGS, isMissing, textProblem, type AppTextEntry } from "../../lib/app-text";
import { searchTexts } from "../../lib/app-text-search";
import { readLiveRelease } from "../../lib/app-text-live";
import {
  byId,
  findDraft,
  findRow,
  liveById,
  loadPending,
  namesById,
  publishProblems,
  publishAppText,
  readCatalog,
  readOverrides,
  resetAppTextDraft,
  restoreAppTextRelease,
  rowView,
  saveAppTextDraft,
  textId,
} from "../../lib/app-text-admin";
import { getAiLogs } from "../../lib/ai-log";
import {
  AUTH_ACTIONS,
  assertCanRevokeToken,
  changeCounts,
  changesDigest,
  cutText,
  diffEntries,
  foldAuthState,
  problemMessage,
  redactAiLogEntry,
  revokeStaffMcpToken,
  sampleChanges,
  setAlertRuleEnabled,
  summarizeAiLogs,
  tokenStatus,
} from "../../lib/mcp-platform-admin";
import { defineTool, defineWriteTool, type StaffRole } from "../registry";
import { createdFrom, createdTo, limitField, listResult, must, offsetField, page, uuidField } from "./_shared";

type Row = Record<string, unknown>;
const SUPER: StaffRole[] = ["super_admin"];
const TEXT_MAX = 300;
const langField = z.enum(APP_TEXT_LANGS).describe("en | ar | fr | ch");
const keyField = z.string().trim().min(1).max(300).describe("Text key, e.g. checkout.place_order");
const fullName = (u?: { first_name: string | null; last_name: string | null }) =>
  u ? [u.first_name, u.last_name].filter(Boolean).join(" ") || null : null;

async function userNames(ids: (string | null | undefined)[]) {
  const uniq = [...new Set(ids.filter((x): x is string => !!x))];
  const out = new Map<string, string | null>();
  if (!uniq.length) return out;
  const { data } = must(await supabaseAdmin.from("users").select("id, first_name, last_name").in("id", uniq));
  for (const u of data as { id: string; first_name: string | null; last_name: string | null }[]) out.set(u.id, fullName(u));
  return out;
}

// ───────────────────────── app text: reads ─────────────────────────

export const searchAppText = defineTool({
  name: "search_app_text",
  title: "Search app text",
  description:
    "Search the app text catalog (typo-tolerant) by key or wording in en/fr/ar/ch. Per language: built-in, draft (who/when), live value, unpublished flag. Filter by section or status (changed, unpublished, built_in_changed, missing).",
  roles: SUPER,
  input: {
    query: z.string().trim().max(200).optional().describe("Words from the key or any language"),
    section: z.string().trim().max(100).optional().describe("First key segment, e.g. checkout"),
    status: z.enum(["all", "changed", "unpublished", "built_in_changed", "missing"]).default("all"),
    limit: limitField,
    offset: offsetField,
  },
  handler: async (a) => {
    const { offset, limit } = page(a);
    const [catalog, overrides, live] = await Promise.all([readCatalog(), readOverrides(), readLiveRelease()]);
    const drafts = byId(overrides);
    const liveMap = liveById(live.entries);
    const names = await namesById(overrides.map((o) => o.updated_by));
    const touched = new Set([...overrides, ...live.entries].map((e) => e.key));
    const scope = catalog.filter(
      (row) => (!row.removed_at || touched.has(row.key)) && (!a.section || row.key.split(".")[0] === a.section)
    );
    const { items, fuzzy } = searchTexts(
      scope.map((row) => ({
        item: row,
        key: row.key,
        texts: APP_TEXT_LANGS.flatMap((l) => [row[l] ?? "", drafts.get(textId(row.key, l))?.value ?? ""]).filter(Boolean),
      })),
      a.query
    );
    const views = items
      .map((row) => ({ row, view: rowView(row, drafts, liveMap, names) }))
      .filter(({ row, view }) => {
        const cells = Object.values(view.langs);
        switch (a.status) {
          case "all": return true;
          case "missing": return isMissing(row);
          case "changed": return cells.some((x) => x.draft || x.live !== null);
          case "unpublished": return cells.some((x) => x.unpublished);
          default: return cells.some((x) => x.built_in_changed);
        }
      })
      .map(({ view }) => view);
    const slice = views.slice(offset, offset + limit).map((v) => ({
      key: v.key,
      removed: v.removed,
      langs: Object.fromEntries(
        Object.entries(v.langs).map(([l, c]) => [
          l,
          {
            built_in: cutText(c.built_in, TEXT_MAX),
            draft: c.draft && { value: cutText(c.draft.value, TEXT_MAX), updated_at: c.draft.updated_at, updated_by: c.draft.updated_by },
            live: cutText(c.live, TEXT_MAX),
            unpublished: c.unpublished,
            built_in_changed: c.built_in_changed,
          },
        ])
      ),
    }));
    return {
      data: { ...listResult(slice, views.length, offset), live_version: live.version, fuzzy },
      rowCount: slice.length,
    };
  },
});

export const listAppTextChanges = defineTool({
  name: "list_app_text_changes",
  title: "Unpublished app text changes",
  description:
    "What the next app-text publish would change for users: key, language, live (before) vs draft (after), whether it resets to built-in, rule problems, who edited and when. Plus the live release version.",
  roles: SUPER,
  input: { limit: limitField, offset: offsetField },
  handler: async (a) => {
    const { offset, limit } = page(a);
    const { live, changes, overrides } = await loadPending();
    const draftBy = byId(overrides);
    const names = await namesById(overrides.map((o) => o.updated_by));
    const items = changes.slice(offset, offset + limit).map((c) => {
      const d = draftBy.get(textId(c.key, c.lang));
      return {
        key: c.key,
        lang: c.lang,
        before: cutText(c.before, TEXT_MAX),
        after: cutText(c.after, TEXT_MAX),
        reset_to_built_in: c.reset,
        problem: c.problem,
        edited_by: d?.updated_by ? names.get(d.updated_by) ?? null : null,
        edited_at: d?.updated_at ?? null,
      };
    });
    return { data: { ...listResult(items, changes.length, offset), live_version: live.version }, rowCount: items.length };
  },
});

export const listAppTextReleases = defineTool({
  name: "list_app_text_releases",
  title: "App text releases",
  description:
    "Published app-text releases, newest first: version, note, who published, when, number of entries, and the version it restored (if a rollback). Also the live version.",
  roles: SUPER,
  input: { limit: limitField, offset: offsetField },
  handler: async (a) => {
    const { offset, from, to } = page(a);
    const res = must(
      await supabaseAdmin
        .from("app_text_releases")
        .select("version, entries, note, restored_from, published_by, published_at", { count: "exact" })
        .order("version", { ascending: false })
        .range(from, to)
    );
    const rows = res.data as unknown as { version: number; entries: AppTextEntry[]; note: string | null; restored_from: number | null; published_by: string | null; published_at: string }[];
    const names = await namesById(rows.map((r) => r.published_by));
    const items = rows.map((r) => ({
      version: r.version,
      note: cutText(r.note, 200),
      restored_from: r.restored_from,
      published_at: r.published_at,
      published_by: r.published_by ? names.get(r.published_by) ?? null : null,
      entry_count: r.entries.length,
    }));
    return { data: { ...listResult(items, res.count, offset), live_version: rows[0] && offset === 0 ? rows[0].version : undefined }, rowCount: items.length };
  },
});

// ───────────────────────── app text: writes ─────────────────────────

const staleMsg = "Someone changed this text meanwhile. Run the dry-run again.";

export const setAppTextDraft = defineWriteTool({
  name: "set_app_text_draft",
  title: "Set app text draft",
  description:
    "Save a DRAFT of one app text (key + language). Not visible to users until publish_app_text. Placeholders ({{n}}) must match the built-in text. Setting the built-in wording clears the draft.",
  roles: SUPER,
  idempotent: true,
  input: { key: keyField, lang: langField, value: z.string().min(1).max(20000).describe("New wording (max 2000 chars after validation)") },
  preview: async (a) => {
    const row = await findRow(a.key);
    const problem = textProblem(row, a.lang, a.value);
    if (problem) throw new Error(problemMessage(problem));
    const draft = await findDraft(a.key, a.lang);
    const builtIn = row![a.lang] as string;
    return {
      current: { built_in: cutText(builtIn, TEXT_MAX), draft: draft ? cutText(draft.value, TEXT_MAX) : null, draft_updated_at: draft?.updated_at ?? null },
      would: a.value === builtIn ? { draft: null, note: "Same as the built-in text: the draft is cleared." } : { draft: cutText(a.value, TEXT_MAX) },
      side_effects: ["Draft only: users see nothing until a release is published."],
    };
  },
  apply: async (a, ctx, pv) => {
    const row = await findRow(a.key);
    const problem = textProblem(row, a.lang, a.value);
    if (problem) throw new Error(problemMessage(problem));
    // Compare-and-set against the draft version the confirmed preview showed.
    const expected = (pv.current as { draft_updated_at: string | null }).draft_updated_at;
    const out = await saveAppTextDraft({
      key: a.key,
      lang: a.lang,
      value: a.value,
      expectedUpdatedAt: expected,
      actorId: ctx.user.id,
    });
    if (out.kind === "not_found") throw new Error("No such text key.");
    if (out.kind === "invalid") throw new Error(problemMessage(out.problem));
    if (out.kind === "stale") throw new Error(staleMsg);
    return { data: { key: a.key, lang: a.lang, draft: a.value === row![a.lang] ? null : cutText(a.value, TEXT_MAX), published: false }, rowCount: 1 };
  },
});

export const discardAppTextDraft = defineWriteTool({
  name: "discard_app_text_draft",
  title: "Discard app text draft",
  description:
    "Delete the DRAFT of one app text (key + language). The text goes back to the built-in wording on the next publish; what users see now does not change.",
  roles: SUPER,
  destructive: true,
  idempotent: true,
  input: { key: keyField, lang: langField },
  preview: async (a) => {
    const row = await findRow(a.key);
    if (!row) throw new Error("No such text key.");
    const draft = await findDraft(a.key, a.lang);
    if (!draft) throw new Error("There is no draft for this key and language.");
    return {
      current: { draft: cutText(draft.value, TEXT_MAX), built_in: cutText(row[a.lang], TEXT_MAX), updated_at: draft.updated_at },
      would: { draft: null },
      side_effects: ["Draft only: users see nothing until a release is published."],
    };
  },
  apply: async (a, _ctx, pv) => {
    const expected = (pv.current as { updated_at: string }).updated_at;
    const out = await resetAppTextDraft({ key: a.key, lang: a.lang, expectedUpdatedAt: expected });
    if (out.kind === "not_found") throw new Error("No such text key.");
    if (out.kind === "stale") throw new Error(staleMsg);
    return { data: { key: a.key, lang: a.lang, discarded: true }, rowCount: 1 };
  },
});

const expectedVersionField = z
  .number()
  .int()
  .min(0)
  .optional()
  .describe("live_version from the dry-run; the call fails if another release landed meanwhile.");

export const publishAppTextTool = defineWriteTool({
  name: "publish_app_text",
  title: "Publish app text release",
  description:
    "Publish ALL pending app-text drafts as a new release. GOES LIVE to every app user on their next sync. Dry-run shows the changed-key count and before -> after samples. Fails if any draft breaks a rule.",
  roles: SUPER,
  destructive: true,
  input: {
    note: z.string().trim().max(400).optional().describe("Release note shown in the dashboard (default: your reason)"),
    expected_version: expectedVersionField,
  },
  preview: async (a) => {
    const { live, changes, catalog, overrides } = await loadPending();
    if (a.expected_version !== undefined && a.expected_version !== live.version) {
      throw new Error(`Another release was published meanwhile (live is v${live.version}). Run the dry-run again.`);
    }
    const problems = publishProblems(catalog, overrides);
    if (problems.length) {
      const p = problems[0];
      throw new Error(`${problems.length} draft(s) break a rule, e.g. ${p.key} (${p.lang}): ${problemMessage(p.problem)}`);
    }
    if (!changes.length) throw new Error("Nothing to publish.");
    return {
      current: { live_version: live.version },
      would: {
        new_version: live.version + 1,
        changes: changeCounts(changes),
        pending_drafts: changesDigest(overrides),
        sample: sampleChanges(changes),
      },
      side_effects: [
        "Every app user receives the new text on their next sync.",
        "All pending drafts are published together; drafts reset to match the release.",
        "Undo with restore_app_text_release.",
      ],
    };
  },
  apply: async (a, ctx, pv) => {
    const liveVersion = (pv.current as { live_version: number }).live_version;
    const out = await publishAppText({
      expectedVersion: liveVersion,
      note: `${a.note ?? a.reason} (via MCP)`.slice(0, 500),
      actorId: ctx.user.id,
    });
    if (out.kind === "stale") throw new Error("Another release was published meanwhile. Run the dry-run again.");
    if (out.kind === "nothing") throw new Error("Nothing to publish.");
    if (out.kind === "invalid") throw new Error(`${out.problems.length} draft(s) break a rule, e.g. ${out.problems[0].key}: ${problemMessage(out.problems[0].problem)}`);
    return { data: { version: out.version, previous_version: liveVersion }, rowCount: 1 };
  },
});

export const restoreAppTextReleaseTool = defineWriteTool({
  name: "restore_app_text_release",
  title: "Roll back app text release",
  description:
    "Roll back app text: republish an older release's wording as a new release. GOES LIVE to every app user. DISCARDS all unpublished drafts. Dry-run shows changed keys and before -> after samples.",
  roles: SUPER,
  destructive: true,
  input: {
    version: z.number().int().min(1).describe("Release version to go back to (see list_app_text_releases)"),
    expected_version: expectedVersionField,
  },
  preview: async (a) => {
    const live = await readLiveRelease();
    if (a.expected_version !== undefined && a.expected_version !== live.version) {
      throw new Error(`Another release was published meanwhile (live is v${live.version}). Run the dry-run again.`);
    }
    if (a.version === live.version) throw new Error("That release is already live.");
    const { data, error } = await supabaseAdmin.from("app_text_releases").select("version, entries").eq("version", a.version).maybeSingle();
    if (error) throw new Error(`Database error: ${error.message}`);
    if (!data) throw new Error("Release not found.");
    const diff = diffEntries(live.entries, data.entries as AppTextEntry[]);
    const drafts = await readOverrides();
    return {
      current: { live_version: live.version, unpublished_drafts: drafts.length, discarded_drafts: changesDigest(drafts) },
      would: { new_version: live.version + 1, restores: a.version, changes: changeCounts(diff), sample: sampleChanges(diff) },
      side_effects: [
        "Every app user receives the older wording on their next sync.",
        `Discards all ${drafts.length} unpublished draft(s).`,
      ],
    };
  },
  apply: async (a, ctx, pv) => {
    const liveVersion = (pv.current as { live_version: number }).live_version;
    const out = await restoreAppTextRelease({ version: a.version, expectedVersion: liveVersion, actorId: ctx.user.id });
    if (out.kind === "stale") throw new Error("Another release was published meanwhile. Run the dry-run again.");
    if (out.kind === "not_found") throw new Error("Release not found.");
    return { data: { version: out.version, restored_from: a.version, previous_version: liveVersion }, rowCount: 1 };
  },
});

// ───────────────────────── AI logs ─────────────────────────

const AI_NOTE =
  "Live buffer of this server instance only (last 500 AI calls, lost on restart), not a full history.";

export const aiUsageSummary = defineTool({
  name: "ai_usage_summary",
  title: "AI usage summary",
  description:
    "AI usage and errors from the live in-memory log (this instance, last 500 calls): calls, errors, rate-limit/quota hits, error rate, tokens, avg latency, grouped by day, feature, model or provider. No prompts.",
  roles: SUPER,
  input: { group_by: z.enum(["day", "feature", "model", "provider"]).default("day") },
  handler: async (a) => {
    const logs = getAiLogs(0, 500);
    const rows = summarizeAiLogs(logs, a.group_by);
    return {
      data: {
        group_by: a.group_by,
        items: rows,
        total_calls: logs.length,
        oldest: logs[0]?.ts ?? null,
        newest: logs[logs.length - 1]?.ts ?? null,
        note: AI_NOTE,
      },
      rowCount: rows.length,
    };
  },
});

export const listAiLogEvents = defineTool({
  name: "list_ai_log_events",
  title: "AI call log",
  description:
    "Recent AI provider calls, newest first: kind (reply/rate_limit/quota/timeout/error), feature, provider, model, status, tokens, latency. Error text redacted (best-effort), cut to 300 chars. No prompts unless include_prompt (best-effort redacted, may still hold personal data). This instance only.",
  roles: SUPER,
  input: {
    errors_only: z.boolean().optional().describe("Only failed calls"),
    feature: z.string().trim().max(60).optional().describe("Call-site tag, e.g. support-bot"),
    model: z.string().trim().max(120).optional(),
    include_prompt: z.boolean().default(false).describe("Include the end-user prompt (best-effort redacted, cut to 300 chars). Default false."),
    limit: limitField,
    offset: offsetField,
  },
  handler: async (a) => {
    const { offset, limit } = page(a);
    const all = getAiLogs(0, 500)
      .filter((e) => (a.errors_only ? e.kind !== "reply" : true) && (!a.feature || e.source === a.feature) && (!a.model || e.model === a.model))
      .reverse();
    const items = all.slice(offset, offset + limit).map((e) => redactAiLogEntry(e, a.include_prompt));
    return { data: { ...listResult(items, all.length, offset), note: AI_NOTE }, rowCount: items.length };
  },
});

// ───────────────────────── staff access & MCP tokens ─────────────────────────

export const listMcpTokens = defineTool({
  name: "list_mcp_tokens",
  title: "List MCP tokens",
  description:
    "Staff MCP access tokens: name, display prefix, owner, status (active/revoked/expired), created, last used, expires, revoked. Super admin sees everyone's; other staff see their own. Never the token or its hash.",
  input: {
    status: z.enum(["active", "revoked", "expired"]).optional(),
    owner_id: uuidField("Token owner (super admin only)").optional(),
    limit: limitField,
    offset: offsetField,
  },
  handler: async (a, ctx) => {
    const { offset, from, to } = page(a);
    const isSuper = ctx.staffRole === "super_admin";
    const nowIso = new Date().toISOString();
    let q = supabaseAdmin
      .from("staff_mcp_tokens")
      .select("id, user_id, name, token_prefix, last_used_at, expires_at, revoked_at, created_at", { count: "exact" });
    if (!isSuper) q = q.eq("user_id", ctx.user.id);
    else if (a.owner_id) q = q.eq("user_id", a.owner_id);
    if (a.status === "revoked") q = q.not("revoked_at", "is", null);
    if (a.status === "active") q = q.is("revoked_at", null).or(`expires_at.is.null,expires_at.gt.${nowIso}`);
    if (a.status === "expired") q = q.is("revoked_at", null).lte("expires_at", nowIso);
    const { data, count } = must(await q.order("created_at", { ascending: false }).range(from, to));
    const rows = data as unknown as (Row & { id: string; user_id: string; revoked_at: string | null; expires_at: string | null })[];
    const names = isSuper ? await userNames(rows.map((r) => r.user_id)) : new Map<string, string | null>();
    const items = rows.map(({ user_id, ...r }) => ({
      ...r,
      owner_name: isSuper ? names.get(user_id) ?? null : fullName(ctx.user),
      status: tokenStatus(r),
      is_current: r.id === ctx.tokenId,
    }));
    return { data: listResult(items, count, offset), rowCount: items.length };
  },
});

const ALL_STAFF: StaffRole[] = ["ops_admin", "finance_admin", "support_admin", "commerce_admin", "hr_admin"];

export const revokeMcpToken = defineWriteTool({
  name: "revoke_mcp_token",
  title: "Revoke MCP token",
  description:
    "Revoke a staff MCP token (it stops working immediately; cannot be undone, the owner must mint a new one). You can revoke your own tokens; super admin any. Not the token you are connected with.",
  roles: ALL_STAFF,
  destructive: true,
  idempotent: true,
  input: { token_id: uuidField("Token id from list_mcp_tokens") },
  preview: async (a, ctx) => {
    const t = await loadToken(a.token_id);
    assertCanRevokeToken({ token: t, actorId: ctx.user.id, actorIsSuper: ctx.staffRole === "super_admin", currentTokenId: ctx.tokenId });
    const owner = (await userNames([t!.user_id])).get(t!.user_id) ?? null;
    return {
      current: { id: t!.id, name: t!.name, prefix: t!.token_prefix, owner_name: owner, status: tokenStatus(t!), last_used_at: t!.last_used_at },
      would: { status: "revoked" },
      side_effects: ["Any client using this token is rejected from its next request.", "Revocation cannot be undone."],
    };
  },
  apply: async (a, ctx) => {
    const t = await loadToken(a.token_id);
    assertCanRevokeToken({ token: t, actorId: ctx.user.id, actorIsSuper: ctx.staffRole === "super_admin", currentTokenId: ctx.tokenId });
    if (!(await revokeStaffMcpToken(a.token_id))) throw new Error("Token is already revoked.");
    return { data: { token_id: a.token_id, name: t!.name, status: "revoked" }, rowCount: 1 };
  },
});

async function loadToken(id: string) {
  const { data } = must(
    await supabaseAdmin
      .from("staff_mcp_tokens")
      .select("id, user_id, name, token_prefix, last_used_at, expires_at, revoked_at")
      .eq("id", id)
      .maybeSingle()
  );
  return data as unknown as { id: string; user_id: string; name: string; token_prefix: string; last_used_at: string | null; expires_at: string | null; revoked_at: string | null } | null;
}

export const listStaffAuthEvents = defineTool({
  name: "list_staff_auth_events",
  title: "Staff auth events",
  description:
    "Staff security trail, newest first: password changes/resets/recovery, reset emails, MFA enrol/remove/reset, passkey add/remove/reset, with actor and target names. Filter by action, staff member (target), dates.",
  roles: SUPER,
  input: {
    action: z.enum(AUTH_ACTIONS).optional(),
    staff_user_id: uuidField("Staff member the event is about").optional(),
    created_from: createdFrom,
    created_to: createdTo,
    limit: limitField,
    offset: offsetField,
  },
  handler: async (a) => {
    const { offset, from, to } = page(a);
    const r = dateRange(a.created_from, a.created_to);
    let q = supabaseAdmin
      .from("staff_access_events")
      .select("id, actor_id, target_id, action, note, created_at", { count: "exact" })
      .in("action", a.action ? [a.action] : [...AUTH_ACTIONS]);
    if (a.staff_user_id) q = q.eq("target_id", a.staff_user_id);
    if (r.gte) q = q.gte("created_at", r.gte);
    if (r.lt) q = q.lt("created_at", r.lt);
    const { data, count } = must(await q.order("created_at", { ascending: false }).range(from, to));
    const rows = data as unknown as (Row & { actor_id: string | null; target_id: string | null; note: string | null })[];
    const names = await userNames(rows.flatMap((x) => [x.actor_id, x.target_id]));
    const items = rows.map((x) => ({
      ...x,
      note: cutText(x.note, 200),
      actor_name: x.actor_id ? names.get(x.actor_id) ?? null : null,
      target_name: x.target_id ? names.get(x.target_id) ?? null : null,
    }));
    return { data: listResult(items, count, offset), rowCount: items.length };
  },
});

export const staffMfaStatus = defineTool({
  name: "staff_mfa_status",
  title: "Staff MFA status",
  description:
    "Each staff member (name, role) with MFA enrolled, passkey count and last password change, derived from the staff access audit trail (members enrolled before auditing may show none). Optional only_without_mfa.",
  roles: SUPER,
  input: { only_without_mfa: z.boolean().optional(), limit: limitField, offset: offsetField },
  handler: async (a) => {
    const staff = must(
      await supabaseAdmin.from("users").select("id, first_name, last_name, staff_role").not("staff_role", "is", null).order("created_at", { ascending: true }).limit(500)
    ).data as unknown as { id: string; first_name: string | null; last_name: string | null; staff_role: string }[];
    const events = staff.length
      ? (must(
          await supabaseAdmin
            .from("staff_access_events")
            .select("target_id, action, created_at")
            .in("target_id", staff.map((s) => s.id))
            .in("action", [...AUTH_ACTIONS])
            .limit(5000)
        ).data as unknown as { target_id: string; action: string; created_at: string }[])
      : [];
    const by = new Map<string, { action: string; created_at: string }[]>();
    for (const e of events) by.set(e.target_id, [...(by.get(e.target_id) ?? []), e]);
    const all = staff
      .map((s) => ({ id: s.id, name: fullName(s), staff_role: s.staff_role, ...foldAuthState(by.get(s.id) ?? []) }))
      .filter((s) => (a.only_without_mfa ? !s.mfa_enrolled : true));
    const { offset, limit } = page(a);
    const items = all.slice(offset, offset + limit);
    return { data: { ...listResult(items, all.length, offset), source: "staff_access_events (derived)" }, rowCount: items.length };
  },
});

// ───────────────────────── alerts & deep links ─────────────────────────

export const setAlertRuleEnabledTool = defineWriteTool({
  name: "set_alert_rule_enabled",
  title: "Enable/disable alert rule",
  description:
    "Turn a server alert rule on or off (as the dashboard Alerts toggle). Disabled rules stop being evaluated, so no new events or notifications fire for them. Get ids from list_alerts.",
  roles: SUPER,
  idempotent: true,
  input: { rule_id: uuidField("Alert rule id"), enabled: z.boolean() },
  preview: async (a) => {
    const rule = await loadRule(a.rule_id);
    if (rule.enabled === a.enabled) throw new Error(`Rule is already ${a.enabled ? "enabled" : "disabled"}.`);
    return {
      current: rule,
      would: { enabled: a.enabled },
      side_effects: [a.enabled ? "The evaluator starts checking this rule on its next run (about a minute)." : "The evaluator stops checking this rule; no new alerts fire for it."],
    };
  },
  apply: async (a) => {
    const rule = await loadRule(a.rule_id);
    if (rule.enabled === a.enabled) throw new Error(`Rule is already ${a.enabled ? "enabled" : "disabled"}.`);
    if (!(await setAlertRuleEnabled(a.rule_id, a.enabled))) throw new Error("Alert rule not found.");
    return { data: { rule_id: a.rule_id, name: rule.name, enabled: a.enabled }, rowCount: 1 };
  },
});

async function loadRule(id: string) {
  const { data } = must(
    await supabaseAdmin.from("alert_rules").select("id, name, metric, comparator, threshold, severity, enabled").eq("id", id).maybeSingle()
  );
  if (!data) throw new Error("Alert rule not found.");
  return data as unknown as { id: string; name: string; metric: string; comparator: string; threshold: number; severity: string; enabled: boolean };
}

export const listDeepLinks = defineTool({
  name: "list_deep_links",
  title: "List deep links",
  description:
    "Managed deep links, newest first: slug, title, audience role, app route, resolved link, campaign, active flag, clicks, expiry. Filter by role, campaign, active, or search slug/title.",
  roles: ["support_admin"],
  input: {
    role: z.enum(["customer", "rider", "merchant", "agent", "auth", "shared"]).optional(),
    campaign: z.string().trim().max(80).optional(),
    active: z.boolean().optional(),
    search: z.string().trim().max(80).optional().describe("Slug or title"),
    limit: limitField,
    offset: offsetField,
  },
  handler: async (a) => {
    const { offset, from, to } = page(a);
    let q = supabaseAdmin
      .from("deep_links")
      .select("id, slug, title, role, route_path, deep_link, web_url, campaign, is_active, clicks, expires_at, created_at", { count: "exact" });
    if (a.role) q = q.eq("role", a.role);
    if (a.campaign) q = q.eq("campaign", a.campaign);
    if (a.active !== undefined) q = q.eq("is_active", a.active);
    if (a.search) {
      const s = sanitizeSearch(a.search);
      if (s) q = q.or(`slug.ilike.%${s}%,title.ilike.%${s}%`);
    }
    const { data, count } = must(await q.order("created_at", { ascending: false }).range(from, to));
    const items = data as unknown as Row[];
    return { data: listResult(items, count, offset), rowCount: items.length };
  },
});

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const PLATFORM_ADMIN_TOOLS: any[] = [
  searchAppText,
  listAppTextChanges,
  listAppTextReleases,
  setAppTextDraft,
  discardAppTextDraft,
  publishAppTextTool,
  restoreAppTextReleaseTool,
  aiUsageSummary,
  listAiLogEvents,
  listMcpTokens,
  revokeMcpToken,
  listStaffAuthEvents,
  staffMfaStatus,
  setAlertRuleEnabledTool,
  listDeepLinks,
];
