// Staff CRUD for rider / agent partner benefits (mounted at /perks/admin).
import { AUDIENCE_CONFIG, buildBenefitWrite } from "../../lib/perks-admin";
import { isMissingRelation } from "../../lib/referral-settings";
import { supabaseAdmin } from "../../lib/supabase";
import { requireStaffRole } from "../../middleware/staff-roles";
import { bearer, createRoute, errorResponses, json, router } from "../../openapi";
import {
  AdminPerkBenefitListResponse,
  AdminPerkBenefitResponse,
  AdminPerkOkResponse,
  AudienceIdParam,
  AudienceParam,
  createPerkBenefitSchema,
  updatePerkBenefitSchema,
} from "../../validators/perks-admin";

const app = router();
type Row = Record<string, any>;

const staff = requireStaffRole("ops_admin");
const commonErrors = { 401: errorResponses[401], 403: errorResponses[403] };

const MIGRATION_PENDING = {
  error: "Rider perks need the growth_admin migration.",
  code: "migration_pending",
} as const;

const toBenefit = (b: Row) => ({
  id: b.id as string,
  partner_name: b.partner_name as string,
  offer_text: b.offer_text as string,
  offer_title: (b.offer_title as string) ?? null,
  subtext: (b.subtext as string) ?? null,
  category: b.category as string,
  image_url: (b.image_url as string) ?? null,
  about_text: (b.about_text as string) ?? null,
  redeem_steps: (b.redeem_steps as string[]) ?? [],
  terms: (b.terms as string[]) ?? [],
  phone: (b.phone as string) ?? null,
  location: (b.location as string) ?? null,
  valid_until: (b.valid_until as string) ?? null,
  is_active: !!b.is_active,
  sort_order: Number(b.sort_order ?? 0),
  created_at: b.created_at as string,
  updated_at: b.updated_at as string,
});

// ─── GET /{audience}/benefits ────────────────────────────────────────
app.openapi(
  createRoute({
    tags: ["admin-perks"],
    security: bearer,
    middleware: [staff] as const,
    method: "get",
    path: "/{audience}/benefits",
    operationId: "listPerkBenefits",
    request: { params: AudienceParam },
    responses: { 200: json(AdminPerkBenefitListResponse), 400: errorResponses[400], 503: errorResponses[400], ...commonErrors },
  }),
  async (c) => {
    const { audience } = c.req.valid("param");
    const { data, error } = await supabaseAdmin
      .from(AUDIENCE_CONFIG[audience].benefits)
      .select("*")
      .order("sort_order", { ascending: true })
      .order("created_at", { ascending: false });
    if (error) return isMissingRelation(error) ? c.json(MIGRATION_PENDING, 503) : c.json({ error: error.message }, 400);
    return c.json({ benefits: ((data ?? []) as Row[]).map(toBenefit) }, 200);
  }
);

// ─── POST /{audience}/benefits ───────────────────────────────────────
app.openapi(
  createRoute({
    tags: ["admin-perks"],
    security: bearer,
    middleware: [staff] as const,
    method: "post",
    path: "/{audience}/benefits",
    operationId: "createPerkBenefit",
    request: { params: AudienceParam, body: { ...json(createPerkBenefitSchema), required: true } },
    responses: { 201: json(AdminPerkBenefitResponse, "Created"), 400: errorResponses[400], 503: errorResponses[400], ...commonErrors },
  }),
  async (c) => {
    const { audience } = c.req.valid("param");
    const built = buildBenefitWrite(audience, c.req.valid("json"), false);
    if (!built.ok) return c.json({ error: built.error }, 400);
    const { data, error } = await supabaseAdmin
      .from(AUDIENCE_CONFIG[audience].benefits)
      .insert(built.value)
      .select("*")
      .single();
    if (error) return isMissingRelation(error) ? c.json(MIGRATION_PENDING, 503) : c.json({ error: error.message }, 400);
    return c.json({ benefit: toBenefit(data) }, 201);
  }
);

// ─── PATCH /{audience}/benefits/{id} ─────────────────────────────────
app.openapi(
  createRoute({
    tags: ["admin-perks"],
    security: bearer,
    middleware: [staff] as const,
    method: "patch",
    path: "/{audience}/benefits/{id}",
    operationId: "updatePerkBenefit",
    request: { params: AudienceIdParam, body: { ...json(updatePerkBenefitSchema), required: true } },
    responses: {
      200: json(AdminPerkBenefitResponse),
      400: errorResponses[400],
      404: errorResponses[404],
      503: errorResponses[400],
      ...commonErrors,
    },
  }),
  async (c) => {
    const { audience, id } = c.req.valid("param");
    const built = buildBenefitWrite(audience, c.req.valid("json"), true);
    if (!built.ok) return c.json({ error: built.error }, 400);
    const { data, error } = await supabaseAdmin
      .from(AUDIENCE_CONFIG[audience].benefits)
      .update(built.value)
      .eq("id", id)
      .select("*")
      .maybeSingle();
    if (error) return isMissingRelation(error) ? c.json(MIGRATION_PENDING, 503) : c.json({ error: error.message }, 400);
    if (!data) return c.json({ error: "Benefit not found" }, 404);
    return c.json({ benefit: toBenefit(data) }, 200);
  }
);

// ─── DELETE /{audience}/benefits/{id} ────────────────────────────────
app.openapi(
  createRoute({
    tags: ["admin-perks"],
    security: bearer,
    middleware: [staff] as const,
    method: "delete",
    path: "/{audience}/benefits/{id}",
    operationId: "deletePerkBenefit",
    request: { params: AudienceIdParam },
    responses: {
      200: json(AdminPerkOkResponse),
      400: errorResponses[400],
      404: errorResponses[404],
      503: errorResponses[400],
      ...commonErrors,
    },
  }),
  async (c) => {
    const { audience, id } = c.req.valid("param");
    const { data, error } = await supabaseAdmin
      .from(AUDIENCE_CONFIG[audience].benefits)
      .delete()
      .eq("id", id)
      .select("id");
    if (error) return isMissingRelation(error) ? c.json(MIGRATION_PENDING, 503) : c.json({ error: error.message }, 400);
    if (!data?.length) return c.json({ error: "Benefit not found" }, 404);
    return c.json({ ok: true as const }, 200);
  }
);

export default app;
