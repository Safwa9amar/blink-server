// Staff CRUD for rider / agent challenges (mounted at /perks/admin).
import {
  AUDIENCE_CONFIG,
  buildChallengeInsert,
  canDeleteChallenge,
  checkChallengePatch,
  isHasParticipantsError,
  summarizeParticipants,
  type Audience,
  type ParticipantStats,
} from "../../lib/perks-admin";
import { isMissingRelation } from "../../lib/referral-settings";
import { supabaseAdmin } from "../../lib/supabase";
import { requireStaffRole } from "../../middleware/staff-roles";
import { bearer, createRoute, errorResponses, json, router } from "../../openapi";
import {
  AdminPerkChallengeListResponse,
  AdminPerkChallengeResponse,
  AdminPerkOkResponse,
  AudienceIdParam,
  AudienceParam,
  createPerkChallengeSchema,
  updatePerkChallengeSchema,
} from "../../validators/perks-admin";

const app = router();
type Row = Record<string, any>;

const staff = requireStaffRole("ops_admin");
const commonErrors = { 401: errorResponses[401], 403: errorResponses[403] };

const MIGRATION_PENDING = {
  error: "Rider perks need the growth_admin migration.",
  code: "migration_pending",
} as const;

const noStats: ParticipantStats = { joined: 0, won: 0, paid_out: 0 };

function toChallenge(r: Row, stats?: ParticipantStats) {
  const s = stats ?? noStats;
  return {
    id: r.id as string,
    title: r.title as string,
    image_url: (r.image_url as string) ?? null,
    rules: r.rules as string,
    reward_amount: Number(r.reward_amount),
    target_trips: r.target_trips != null ? Number(r.target_trips) : null,
    target_operations: r.target_operations != null ? Number(r.target_operations) : null,
    target_orders: r.target_orders != null ? Number(r.target_orders) : null,
    operation_type: (r.operation_type as "deposit" | "withdrawal") ?? null,
    hour_from: r.hour_from ?? null,
    hour_to: r.hour_to ?? null,
    max_cancellations: r.max_cancellations ?? null,
    starts_at: r.starts_at as string,
    ends_at: r.ends_at as string,
    is_active: !!r.is_active,
    created_at: r.created_at as string,
    updated_at: r.updated_at as string,
    joined: s.joined,
    won: s.won,
    paid_out: s.paid_out,
  };
}

async function statsFor(audience: Audience, ids: string[]) {
  if (!ids.length) return new Map<string, ParticipantStats>();
  const { data } = await supabaseAdmin
    .from(AUDIENCE_CONFIG[audience].participants)
    .select("challenge_id, status, reward_amount")
    .in("challenge_id", ids);
  return summarizeParticipants((data ?? []) as Row[]);
}

async function joinedCount(audience: Audience, id: string) {
  const { count } = await supabaseAdmin
    .from(AUDIENCE_CONFIG[audience].participants)
    .select("challenge_id", { count: "exact", head: true })
    .eq("challenge_id", id);
  return count ?? 0;
}

// ─── GET /{audience}/challenges ──────────────────────────────────────
app.openapi(
  createRoute({
    tags: ["admin-perks"],
    security: bearer,
    middleware: [staff] as const,
    method: "get",
    path: "/{audience}/challenges",
    operationId: "listPerkChallenges",
    request: { params: AudienceParam },
    responses: {
      200: json(AdminPerkChallengeListResponse),
      400: errorResponses[400],
      503: errorResponses[400],
      ...commonErrors,
    },
  }),
  async (c) => {
    const { audience } = c.req.valid("param");
    const { data, error } = await supabaseAdmin
      .from(AUDIENCE_CONFIG[audience].challenges)
      .select("*")
      .order("ends_at", { ascending: false })
      .order("id", { ascending: false });
    if (error) return isMissingRelation(error) ? c.json(MIGRATION_PENDING, 503) : c.json({ error: error.message }, 400);
    const rows = (data ?? []) as Row[];
    const stats = await statsFor(audience, rows.map((r) => r.id));
    return c.json({ challenges: rows.map((r) => toChallenge(r, stats.get(r.id))) }, 200);
  }
);

// ─── POST /{audience}/challenges ─────────────────────────────────────
app.openapi(
  createRoute({
    tags: ["admin-perks"],
    security: bearer,
    middleware: [staff] as const,
    method: "post",
    path: "/{audience}/challenges",
    operationId: "createPerkChallenge",
    request: { params: AudienceParam, body: { ...json(createPerkChallengeSchema), required: true } },
    responses: {
      201: json(AdminPerkChallengeResponse, "Created"),
      400: errorResponses[400],
      503: errorResponses[400],
      ...commonErrors,
    },
  }),
  async (c) => {
    const { audience } = c.req.valid("param");
    const built = buildChallengeInsert(audience, c.req.valid("json"));
    if (!built.ok) return c.json({ error: built.error }, 400);
    const { data, error } = await supabaseAdmin
      .from(AUDIENCE_CONFIG[audience].challenges)
      .insert(built.value)
      .select("*")
      .single();
    if (error) return isMissingRelation(error) ? c.json(MIGRATION_PENDING, 503) : c.json({ error: error.message }, 400);
    return c.json({ challenge: toChallenge(data) }, 201);
  }
);

// ─── PATCH /{audience}/challenges/{id} ───────────────────────────────
app.openapi(
  createRoute({
    tags: ["admin-perks"],
    security: bearer,
    middleware: [staff] as const,
    method: "patch",
    path: "/{audience}/challenges/{id}",
    operationId: "updatePerkChallenge",
    request: { params: AudienceIdParam, body: { ...json(updatePerkChallengeSchema), required: true } },
    responses: {
      200: json(AdminPerkChallengeResponse),
      400: errorResponses[400],
      404: errorResponses[404],
      409: errorResponses[409],
      503: errorResponses[400],
      ...commonErrors,
    },
  }),
  async (c) => {
    const { audience, id } = c.req.valid("param");
    const table = AUDIENCE_CONFIG[audience].challenges;
    const { data: current, error: readErr } = await supabaseAdmin.from(table).select("*").eq("id", id).maybeSingle();
    if (readErr) return isMissingRelation(readErr) ? c.json(MIGRATION_PENDING, 503) : c.json({ error: readErr.message }, 400);
    if (!current) return c.json({ error: "Challenge not found" }, 404);

    const joined = await joinedCount(audience, id);
    const checked = checkChallengePatch(audience, current as Row, c.req.valid("json"), joined);
    if (!checked.ok) {
      return checked.status === 409
        ? c.json({ error: checked.error, code: checked.code }, 409)
        : c.json({ error: checked.error }, 400);
    }
    const { data, error } = await supabaseAdmin.from(table).update(checked.value).eq("id", id).select("*").maybeSingle();
    if (isHasParticipantsError(error)) {
      // Someone joined between our read and the write: the DB guard refused it.
      return c.json({ error: "Someone just joined this challenge, so it can no longer change.", code: "has_participants" }, 409);
    }
    if (error) return c.json({ error: error.message }, 400);
    if (!data) return c.json({ error: "Challenge not found" }, 404);
    const stats = await statsFor(audience, [id]);
    return c.json({ challenge: toChallenge(data, stats.get(id)) }, 200);
  }
);

// ─── DELETE /{audience}/challenges/{id} ──────────────────────────────
app.openapi(
  createRoute({
    tags: ["admin-perks"],
    security: bearer,
    middleware: [staff] as const,
    method: "delete",
    path: "/{audience}/challenges/{id}",
    operationId: "deletePerkChallenge",
    request: { params: AudienceIdParam },
    responses: {
      200: json(AdminPerkOkResponse),
      400: errorResponses[400],
      404: errorResponses[404],
      409: errorResponses[409],
      503: errorResponses[400],
      ...commonErrors,
    },
  }),
  async (c) => {
    const { audience, id } = c.req.valid("param");
    const table = AUDIENCE_CONFIG[audience].challenges;
    const { data: current, error: readErr } = await supabaseAdmin.from(table).select("id").eq("id", id).maybeSingle();
    if (readErr) return isMissingRelation(readErr) ? c.json(MIGRATION_PENDING, 503) : c.json({ error: readErr.message }, 400);
    if (!current) return c.json({ error: "Challenge not found" }, 404);
    const refused = canDeleteChallenge(await joinedCount(audience, id));
    if (refused) return c.json({ error: refused.error, code: refused.code }, 409);
    const { error } = await supabaseAdmin.from(table).delete().eq("id", id);
    if (isHasParticipantsError(error)) {
      return c.json({ error: "Someone just joined this challenge, so it can no longer be deleted.", code: "has_participants" }, 409);
    }
    if (error) return c.json({ error: error.message }, 400);
    return c.json({ ok: true as const }, 200);
  }
);

export default app;
