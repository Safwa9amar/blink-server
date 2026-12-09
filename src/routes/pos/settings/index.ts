// POS "settings" endpoints (domain D5) — mounted at /pos/settings (routes/pos/index.ts).
// The store's invoice header/footer + tax ids (stores.pos_settings), with the read-only
// store name / logo / phone. Print templates read GET (every role prints receipts).
import { supabaseAdmin } from "../../../lib/supabase";
import { getPos, requirePosRole } from "../../../middleware/pos-auth";
import { bearer, createRoute, errorResponses, json, router } from "../../../openapi";
import { env } from "../../../config/env";
import { TILL_SETTING_KEYS, tillFields } from "../../../lib/pos-till-settings";
import { OFFLINE_LIMIT_BOUNDS, offlineLimits, offlineLimitsError, ownOfflineLimits } from "../../../lib/pos-sync";
import { PosOfflineSettingsResponse, PosSettingsResponse, posOfflineSettingsBody, posSettingsBody } from "../../../validators/pos-settings";

const app = router();

const OFFLINE_KEYS = ["offline_warn_h", "offline_block_h"] as const;

/** Invoice fields only: the numeric offline limits live in the same jsonb but are not part of the invoice settings. */
function invoiceFields(raw: unknown): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  for (const [k, v] of Object.entries(raw)) {
    if ((OFFLINE_KEYS as readonly string[]).includes(k) || (TILL_SETTING_KEYS as readonly string[]).includes(k)) continue;
    if (typeof v === "string") out[k] = v;
  }
  return { ...out, ...tillFields(raw) };
}

function offlineView(posSettings: unknown) {
  const own = ownOfflineLimits(posSettings);
  const defaults = offlineLimits(env);
  const eff = own ?? defaults;
  return { warn_h: eff.warn_h, block_h: eff.block_h, custom: own !== null, defaults, bounds: { ...OFFLINE_LIMIT_BOUNDS } };
}

async function load(storeId: string) {
  const { data, error } = await supabaseAdmin
    .from("stores")
    .select("id, name, logo, phone, pos_settings")
    .eq("id", storeId)
    .maybeSingle();
  if (error || !data) return null;
  return {
    store: { id: data.id as string, name: data.name as string, logo: (data.logo as string | null) ?? null, phone: (data.phone as string | null) ?? null },
    settings: invoiceFields(data.pos_settings),
    raw: (data.pos_settings && typeof data.pos_settings === "object" && !Array.isArray(data.pos_settings) ? data.pos_settings : {}) as Record<string, unknown>,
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
    return c.json({ store: out.store, settings: out.settings }, 200);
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
    // Start from the raw jsonb so the numeric offline limits (and any other key) survive untouched.
    const next: Record<string, unknown> = { ...current.raw };
    for (const [k, v] of Object.entries(patch)) {
      if (v === undefined) continue;
      if (v === "" || v === null) delete next[k];
      else next[k] = v;
    }
    const { error } = await supabaseAdmin.from("stores").update({ pos_settings: next }).eq("id", storeId);
    if (error) return c.json({ error: error.message }, 400);
    return c.json({ store: current.store, settings: invoiceFields(next) }, 200);
  }
);

// ─── GET /pos/settings/offline ───────────────────────────────────────
app.openapi(
  createRoute({
    method: "get",
    path: "/offline",
    operationId: "posGetOfflineSettings",
    tags: ["pos"],
    security: bearer,
    middleware: [requirePosRole("manager", "cashier", "repair")] as const,
    responses: { 200: json(PosOfflineSettingsResponse), 401: errorResponses[401], 403: errorResponses[403], 404: errorResponses[404] },
  }),
  async (c) => {
    const out = await load(getPos(c).storeId);
    if (!out) return c.json({ error: "Store not found" }, 404);
    return c.json(offlineView(out.raw), 200);
  }
);

// ─── PUT /pos/settings/offline — owner / manager only ────────────────
app.openapi(
  createRoute({
    method: "put",
    path: "/offline",
    operationId: "posUpdateOfflineSettings",
    tags: ["pos"],
    security: bearer,
    middleware: [requirePosRole("manager")] as const,
    request: { body: { ...json(posOfflineSettingsBody), required: true } },
    responses: {
      200: json(PosOfflineSettingsResponse),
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
    const body = c.req.valid("json");
    const next: Record<string, unknown> = { ...current.raw };
    if ("reset" in body) {
      for (const k of OFFLINE_KEYS) delete next[k];
    } else {
      const bad = offlineLimitsError(body.warn_h, body.block_h);
      if (bad) return c.json({ error: bad, code: "invalid_offline_limits" }, 400);
      next.offline_warn_h = body.warn_h;
      next.offline_block_h = body.block_h;
    }
    const { error } = await supabaseAdmin.from("stores").update({ pos_settings: next }).eq("id", storeId);
    if (error) return c.json({ error: error.message }, 400);
    return c.json(offlineView(next), 200);
  }
);

export default app;
