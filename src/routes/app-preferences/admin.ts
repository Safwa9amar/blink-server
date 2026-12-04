// Staff console for the app's text (tag admin-app-preferences → excluded from
// the mobile client by orval). super_admin only: this text includes prices, PIN
// and legal wording. Rules: src/lib/app-text.ts.
import {
  APP_TEXT_LANGS,
  isMissing,
  pendingChanges,
  type AppTextEntry,
  type CatalogRow,
  type OverrideRow,
} from "../../lib/app-text";
import { searchTexts } from "../../lib/app-text-search";
import { readLiveRelease } from "../../lib/app-text-live";
import {
  byId,
  findRow,
  liveById,
  loadPending,
  namesById,
  publishAppText,
  readCatalog,
  readOverrides,
  resetAppTextDraft,
  restoreAppTextRelease,
  rowView,
  saveAppTextDraft,
  OVERRIDE_COLS,
  textId as id,
} from "../../lib/app-text-admin";
import { supabaseAdmin } from "../../lib/supabase";
import { requireStaffRole } from "../../middleware/staff-roles";
import { bearer, createRoute, ErrorSchema, errorResponses, json, router } from "../../openapi";
import {
  AppTextChangesResponse,
  AppTextInvalid,
  AppTextPublishInvalid,
  AppTextReleaseResponse,
  AppTextRowResponse,
  AppTextStale,
  AppTextVersionParam,
  ListAppTextQuery,
  ListAppTextReleasesQuery,
  ListAppTextReleasesResponse,
  ListAppTextResponse,
  PublishAppTextBody,
  ResetAppTextBody,
  RestoreAppTextBody,
  SaveAppTextBody,
} from "../../validators/app-preferences";

const app = router();

const staffOnly = requireStaffRole(); // super_admin

const common = { tags: ["admin-app-preferences"], security: bearer, middleware: staffOnly };

/** The list is read page by page while scrolling and on every search; the catalog
 *  only changes when i18n:catalog runs, so the list may serve a copy up to a minute
 *  old. Saves and publishes always read it fresh. */
const CATALOG_TTL_MS = 60_000;
let catalogCache: { value: Promise<CatalogRow[]>; expires: number } | null = null;
function listCatalog(): Promise<CatalogRow[]> {
  if (catalogCache && Date.now() < catalogCache.expires) return catalogCache.value;
  const entry = { value: readCatalog(), expires: Date.now() + CATALOG_TTL_MS };
  catalogCache = entry;
  entry.value.catch(() => {
    if (catalogCache === entry) catalogCache = null;
  });
  return entry.value;
}
async function currentRow(row: CatalogRow) {
  const { data, error } = await supabaseAdmin.from("app_text_overrides").select(OVERRIDE_COLS).eq("key", row.key);
  if (error) throw new Error(`[app-text] overrides read failed: ${error.message}`);
  const drafts = (data ?? []) as OverrideRow[];
  const live = await readLiveRelease();
  return rowView(row, byId(drafts), liveById(live.entries), await namesById(drafts.map((d) => d.updated_by)));
}

// ─── GET /app-preferences/admin/translations ─────────────────────────
app.openapi(
  createRoute({
    ...common,
    method: "get",
    path: "/admin/translations",
    operationId: "listAppTextAdmin",
    request: { query: ListAppTextQuery },
    responses: {
      200: json(ListAppTextResponse),
      400: errorResponses[400],
      401: errorResponses[401],
      403: errorResponses[403],
    },
  }),
  async (c) => {
    const q = c.req.valid("query");
    const [catalog, overrides, live] = await Promise.all([listCatalog(), readOverrides(), readLiveRelease()]);
    const drafts = byId(overrides);
    const liveMap = liveById(live.entries);
    const names = await namesById(overrides.map((o) => o.updated_by));
    const touched = new Set([...overrides, ...live.entries].map((e) => e.key));
    const scope = catalog.filter(
      (row) => (!row.removed_at || touched.has(row.key)) && (!q.section || row.key.split(".")[0] === q.section)
    );
    const { items: matches, fuzzy } = searchTexts(
      scope.map((row) => ({
        item: row,
        key: row.key,
        texts: APP_TEXT_LANGS.flatMap((l) => [row[l] ?? "", drafts.get(id(row.key, l))?.value ?? ""]).filter(Boolean),
      })),
      q.search
    );

    const views = matches
      .map((row) => ({ row, view: touched.has(row.key) || q.status === "all" || q.status === "missing" ? rowView(row, drafts, liveMap, names) : null }))
      .filter(({ row, view }) => {
        if (q.status === "all") return true;
        if (q.status === "missing") return isMissing(row);
        if (!view) return false;
        const cells = Object.values(view.langs);
        if (q.status === "changed") return cells.some((x) => x.draft || x.live !== null);
        if (q.status === "unpublished") return cells.some((x) => x.unpublished);
        return cells.some((x) => x.built_in_changed);
      })
      .map(({ view }) => view!);

    const from = (q.page - 1) * q.limit;
    const catalogMap = new Map(catalog.map((r) => [r.key, r]));
    return c.json(
      {
        rows: views.slice(from, from + q.limit),
        sections: [...new Set(catalog.filter((r) => !r.removed_at).map((r) => r.key.split(".")[0]))].sort(),
        live_version: live.version,
        fuzzy,
        unpublished_count: pendingChanges(catalogMap, overrides, live.entries).length,
        pagination: { page: q.page, limit: q.limit, total: views.length },
      },
      200
    );
  }
);

// ─── PUT /app-preferences/admin/translations ─────────────────────────
app.openapi(
  createRoute({
    ...common,
    method: "put",
    path: "/admin/translations",
    operationId: "saveAppTextAdmin",
    request: { body: { ...json(SaveAppTextBody), required: true } },
    responses: {
      200: json(AppTextRowResponse),
      400: errorResponses[400],
      401: errorResponses[401],
      403: errorResponses[403],
      404: errorResponses[404],
      409: json(AppTextStale, "Someone changed it since you loaded it"),
      422: json(AppTextInvalid, "The text breaks a rule"),
    },
  }),
  async (c) => {
    const { key, lang, value, expected_updated_at } = c.req.valid("json");
    const out = await saveAppTextDraft({
      key,
      lang,
      value,
      expectedUpdatedAt: expected_updated_at,
      actorId: c.get("user").id,
    });
    if (out.kind === "not_found") return c.json({ error: "Unknown text" }, 404);
    if (out.kind === "invalid") return c.json({ error: "Invalid text", code: "invalid" as const, problem: out.problem }, 422);
    const row = await currentRow(out.row);
    if (out.kind === "stale") return c.json({ error: "Changed by someone else", code: "stale" as const, row }, 409);
    return c.json({ row }, 200);
  }
);

// ─── DELETE /app-preferences/admin/translations ──────────────────────
app.openapi(
  createRoute({
    ...common,
    method: "delete",
    path: "/admin/translations",
    operationId: "resetAppTextAdmin",
    request: { body: { ...json(ResetAppTextBody), required: true } },
    responses: {
      200: json(AppTextRowResponse),
      400: errorResponses[400],
      401: errorResponses[401],
      403: errorResponses[403],
      404: errorResponses[404],
      409: json(AppTextStale, "Someone changed it since you loaded it"),
    },
  }),
  async (c) => {
    const { key, lang, expected_updated_at } = c.req.valid("json");
    const out = await resetAppTextDraft({ key, lang, expectedUpdatedAt: expected_updated_at });
    if (out.kind === "not_found") return c.json({ error: "Unknown text" }, 404);
    const now = await currentRow(out.row);
    if (out.kind === "stale") return c.json({ error: "Changed by someone else", code: "stale" as const, row: now }, 409);
    return c.json({ row: now }, 200);
  }
);

// ─── GET /app-preferences/admin/changes ──────────────────────────────
app.openapi(
  createRoute({
    ...common,
    method: "get",
    path: "/admin/changes",
    operationId: "listAppTextChangesAdmin",
    responses: { 200: json(AppTextChangesResponse), 401: errorResponses[401], 403: errorResponses[403] },
  }),
  async (c) => {
    const { live, changes } = await loadPending();
    return c.json({ live_version: live.version, changes }, 200);
  }
);

// ─── Releases ────────────────────────────────────────────────────────
type ReleaseRow = {
  version: number;
  entries: AppTextEntry[];
  note: string | null;
  restored_from: number | null;
  published_by: string | null;
  published_at: string;
};
const RELEASE_COLS = "version, entries, note, restored_from, published_by, published_at";

const releaseView = (r: ReleaseRow, names: Map<string, string | null>) => ({
  version: r.version,
  note: r.note,
  restored_from: r.restored_from,
  published_at: r.published_at,
  published_by: r.published_by ? names.get(r.published_by) ?? null : null,
  entry_count: r.entries.length,
});

async function releaseByVersion(version: number) {
  const { data, error } = await supabaseAdmin.from("app_text_releases").select(RELEASE_COLS).eq("version", version).single();
  if (error) throw new Error(`[app-text] release read failed: ${error.message}`);
  const r = data as ReleaseRow;
  return releaseView(r, await namesById([r.published_by]));
}

const STALE = { error: "Another release was published meanwhile", code: "stale" };

app.openapi(
  createRoute({
    ...common,
    method: "post",
    path: "/admin/publish",
    operationId: "publishAppTextAdmin",
    request: { body: { ...json(PublishAppTextBody), required: true } },
    responses: {
      200: json(AppTextReleaseResponse),
      400: errorResponses[400],
      401: errorResponses[401],
      403: errorResponses[403],
      409: errorResponses[409],
      422: json(AppTextPublishInvalid, "Some texts break a rule"),
    },
  }),
  async (c) => {
    const { expected_version, note } = c.req.valid("json");
    const out = await publishAppText({ expectedVersion: expected_version, note, actorId: c.get("user").id });
    if (out.kind === "stale") return c.json(STALE, 409);
    if (out.kind === "invalid") return c.json({ error: "Some texts need fixing", code: "invalid" as const, problems: out.problems }, 422);
    if (out.kind === "nothing") return c.json({ error: "Nothing to publish", code: "nothing_to_publish" }, 400);
    return c.json({ release: await releaseByVersion(out.version) }, 200);
  }
);

app.openapi(
  createRoute({
    ...common,
    method: "get",
    path: "/admin/releases",
    operationId: "listAppTextReleasesAdmin",
    request: { query: ListAppTextReleasesQuery },
    responses: {
      200: json(ListAppTextReleasesResponse),
      400: errorResponses[400],
      401: errorResponses[401],
      403: errorResponses[403],
    },
  }),
  async (c) => {
    const { page, limit } = c.req.valid("query");
    const from = (page - 1) * limit;
    const [list, live] = await Promise.all([
      supabaseAdmin
        .from("app_text_releases")
        .select(RELEASE_COLS, { count: "exact" })
        .order("version", { ascending: false })
        .range(from, from + limit - 1),
      readLiveRelease(),
    ]);
    if (list.error) throw new Error(`[app-text] releases read failed: ${list.error.message}`);
    const rows = (list.data ?? []) as ReleaseRow[];
    const names = await namesById(rows.map((r) => r.published_by));
    return c.json(
      {
        releases: rows.map((r) => releaseView(r, names)),
        live_version: live.version,
        pagination: { page, limit, total: list.count ?? 0 },
      },
      200
    );
  }
);

app.openapi(
  createRoute({
    ...common,
    method: "post",
    path: "/admin/releases/{version}/restore",
    operationId: "restoreAppTextAdmin",
    request: { params: AppTextVersionParam, body: { ...json(RestoreAppTextBody), required: true } },
    responses: {
      200: json(AppTextReleaseResponse),
      400: errorResponses[400],
      401: errorResponses[401],
      403: errorResponses[403],
      404: json(ErrorSchema, "No such release"),
      409: errorResponses[409],
    },
  }),
  async (c) => {
    const { version } = c.req.valid("param");
    const out = await restoreAppTextRelease({
      version,
      expectedVersion: c.req.valid("json").expected_version,
      actorId: c.get("user").id,
    });
    if (out.kind === "stale") return c.json(STALE, 409);
    if (out.kind === "not_found") return c.json({ error: "Release not found" }, 404);
    return c.json({ release: await releaseByVersion(out.version) }, 200);
  }
);

export default app;
