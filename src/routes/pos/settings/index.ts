// POS "settings" endpoints (domain D5) — mounted at /pos/settings (routes/pos/index.ts).
// The store's invoice header/footer + tax ids (stores.pos_settings), with the read-only
// store name / logo / phone. Print templates read GET (every role prints receipts).
import { supabaseAdmin } from "../../../lib/supabase";
import { getPos, requirePosRole } from "../../../middleware/pos-auth";
import { bearer, createRoute, errorResponses, json, router } from "../../../openapi";
import { PosSettingsResponse, posSettingsBody } from "../../../validators/pos-settings";

const app = router();

async function load(storeId: string) {
  const { data, error } = await supabaseAdmin
    .from("stores")
    .select("id, name, logo, phone, pos_settings")
    .eq("id", storeId)
    .maybeSingle();
  if (error || !data) return null;
  return {
    store: { id: data.id as string, name: data.name as string, logo: (data.logo as string | null) ?? null, phone: (data.phone as string | null) ?? null },
    settings: (data.pos_settings ?? {}) as Record<string, string>,
  };
}

// ─── GET /pos/settings ───────────────────────────────────────────────
app.openapi(
  createRoute({
    method: "get",
    path: "/",
    operationId: "posGetSettings",
    tags: ["pos"],
    security: bearer,
    middleware: [requirePosRole("manager", "cashier", "repair")] as const,
    responses: { 200: json(PosSettingsResponse), 401: errorResponses[401], 403: errorResponses[403], 404: errorResponses[404] },
  }),
  async (c) => {
    const out = await load(getPos(c).storeId);
    if (!out) return c.json({ error: "Store not found" }, 404);
    return c.json(out, 200);
  }
);

// ─── PUT /pos/settings — merge the given invoice fields ──────────────
app.openapi(
  createRoute({
    method: "put",
    path: "/",
    operationId: "posUpdateSettings",
    tags: ["pos"],
    security: bearer,
    middleware: [requirePosRole("manager", "repair")] as const,
    request: { body: { ...json(posSettingsBody), required: true } },
    responses: {
      200: json(PosSettingsResponse),
      400: errorResponses[400],
      401: errorResponses[401],
      403: errorResponses[403],
      404: errorResponses[404],
    },
  }),
  async (c) => {
    const { storeId } = getPos(c);
    const current = await load(storeId);
    if (!current) return c.json({ error: "Store not found" }, 404);
    const patch = c.req.valid("json");
    // Merge; an empty string clears a field.
    const next: Record<string, string> = { ...current.settings };
    for (const [k, v] of Object.entries(patch)) {
      if (v === undefined) continue;
      if (v === "") delete next[k];
      else next[k] = v;
    }
    const { error } = await supabaseAdmin.from("stores").update({ pos_settings: next }).eq("id", storeId);
    if (error) return c.json({ error: error.message }, 400);
    return c.json({ store: current.store, settings: next }, 200);
  }
);

export default app;
