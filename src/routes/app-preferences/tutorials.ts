// Onboarding tutorial videos per role. GET /app-preferences/tutorials is public (the app reads it
// during sign-up, before login); the staff CRUD under /admin/tutorials is tagged admin-* so orval
// skips it. Rules: lib/tutorial-videos.ts.
import { parseYoutubeId } from "../../lib/tutorial-videos";
import { supabaseAdmin } from "../../lib/supabase";
import { requireStaffRole } from "../../middleware/staff-roles";
import { bearer, createRoute, errorResponses, IdParam, json, router } from "../../openapi";
import {
  AdminTutorialListResponse,
  AdminTutorialResponse,
  CreateTutorialBody,
  TutorialOkResponse,
  TutorialsQuery,
  TutorialsResponse,
  UpdateTutorialBody,
} from "../../validators/app-preferences";

export const publicTutorials = router();
export const adminTutorials = router();

type Row = Record<string, any>;
const view = (r: Row) => ({
  id: r.id as string,
  role: r.role as "customer" | "merchant" | "rider" | "agent",
  title: r.title as { en: string; fr?: string; ar?: string },
  description: (r.description ?? {}) as { en?: string; fr?: string; ar?: string },
  youtube_id: r.youtube_id as string,
  duration_seconds: (r.duration_seconds as number) ?? null,
  sort_order: r.sort_order as number,
});
const adminView = (r: Row) => ({
  ...view(r),
  is_active: !!r.is_active,
  created_at: r.created_at as string,
  updated_at: r.updated_at as string,
});

const NO_TABLE = { error: "Tutorial videos need the merchant_perks_tutorials migration.", code: "migration_pending" } as const;
const isMissingTable = (e: { code?: string } | null) => e?.code === "42P01" || e?.code === "PGRST205";

// ─── GET /app-preferences/tutorials?role= ────────────────────────────
publicTutorials.openapi(
  createRoute({
    method: "get",
    path: "/tutorials",
    operationId: "listTutorialVideos",
    tags: ["app-preferences"],
    request: { query: TutorialsQuery },
    responses: { 200: json(TutorialsResponse) },
  }),
  async (c) => {
    const { role } = c.req.valid("query");
    const { data, error } = await supabaseAdmin
      .from("tutorial_videos")
      .select("*")
      .eq("role", role)
      .eq("is_active", true)
      .order("sort_order", { ascending: true })
      .order("created_at", { ascending: true });
    // Until staff configure videos (or before the migration) the app just sees none.
    if (error) return c.json({ videos: [] }, 200);
    return c.json({ videos: (data ?? []).map(view) }, 200);
  }
);

const common = {
  tags: ["admin-app-preferences"],
  security: bearer,
  middleware: requireStaffRole("ops_admin"),
};
const staffErrors = { 401: errorResponses[401], 403: errorResponses[403] };

// ─── GET /admin/tutorials ────────────────────────────────────────────
adminTutorials.openapi(
  createRoute({
    ...common,
    method: "get",
    path: "/admin/tutorials",
    operationId: "listTutorialVideosAdmin",
    responses: { 200: json(AdminTutorialListResponse), 400: errorResponses[400], 503: errorResponses[400], ...staffErrors },
  }),
  async (c) => {
    const { data, error } = await supabaseAdmin
      .from("tutorial_videos")
      .select("*")
      .order("role")
      .order("sort_order", { ascending: true })
      .order("created_at", { ascending: true });
    if (error) return isMissingTable(error) ? c.json(NO_TABLE, 503) : c.json({ error: error.message }, 400);
    return c.json({ videos: (data ?? []).map(adminView) }, 200);
  }
);

// ─── POST /admin/tutorials ───────────────────────────────────────────
adminTutorials.openapi(
  createRoute({
    ...common,
    method: "post",
    path: "/admin/tutorials",
    operationId: "createTutorialVideoAdmin",
    request: { body: { ...json(CreateTutorialBody), required: true } },
    responses: { 201: json(AdminTutorialResponse, "Created"), 400: errorResponses[400], 503: errorResponses[400], ...staffErrors },
  }),
  async (c) => {
    const body = c.req.valid("json");
    const youtubeId = parseYoutubeId(body.youtube);
    if (!youtubeId) return c.json({ error: "Enter a valid YouTube link or video id" }, 400);
    const { data, error } = await supabaseAdmin
      .from("tutorial_videos")
      .insert({
        role: body.role,
        title: body.title,
        description: body.description ?? {},
        youtube_id: youtubeId,
        duration_seconds: body.duration_seconds ?? null,
        sort_order: body.sort_order ?? 0,
        is_active: body.is_active ?? true,
      })
      .select("*")
      .single();
    if (error) return isMissingTable(error) ? c.json(NO_TABLE, 503) : c.json({ error: error.message }, 400);
    return c.json({ video: adminView(data) }, 201);
  }
);

// ─── PATCH /admin/tutorials/{id} ─────────────────────────────────────
adminTutorials.openapi(
  createRoute({
    ...common,
    method: "patch",
    path: "/admin/tutorials/{id}",
    operationId: "updateTutorialVideoAdmin",
    request: { params: IdParam, body: { ...json(UpdateTutorialBody), required: true } },
    responses: {
      200: json(AdminTutorialResponse),
      400: errorResponses[400],
      404: errorResponses[404],
      ...staffErrors,
    },
  }),
  async (c) => {
    const { id } = c.req.valid("param");
    const { youtube, ...rest } = c.req.valid("json");
    const update: Row = {};
    for (const [k, v] of Object.entries(rest)) if (v !== undefined) update[k] = v;
    if (youtube !== undefined) {
      const youtubeId = parseYoutubeId(youtube);
      if (!youtubeId) return c.json({ error: "Enter a valid YouTube link or video id" }, 400);
      update.youtube_id = youtubeId;
    }
    if (!Object.keys(update).length) return c.json({ error: "Nothing to update" }, 400);
    const { data, error } = await supabaseAdmin.from("tutorial_videos").update(update).eq("id", id).select("*").maybeSingle();
    if (error) return c.json({ error: error.message }, 400);
    if (!data) return c.json({ error: "Video not found" }, 404);
    return c.json({ video: adminView(data) }, 200);
  }
);

// ─── DELETE /admin/tutorials/{id} ────────────────────────────────────
adminTutorials.openapi(
  createRoute({
    ...common,
    method: "delete",
    path: "/admin/tutorials/{id}",
    operationId: "deleteTutorialVideoAdmin",
    request: { params: IdParam },
    responses: { 200: json(TutorialOkResponse), 400: errorResponses[400], 404: errorResponses[404], ...staffErrors },
  }),
  async (c) => {
    const { id } = c.req.valid("param");
    const { data, error } = await supabaseAdmin.from("tutorial_videos").delete().eq("id", id).select("id");
    if (error) return c.json({ error: error.message }, 400);
    if (!data?.length) return c.json({ error: "Video not found" }, 404);
    return c.json({ ok: true as const }, 200);
  }
);
