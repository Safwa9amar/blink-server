// The pricing write paths shared by the staff console routes (src/routes/pricing/*)
// and the staff MCP write tools (src/mcp/tools/pricing-admin.ts). Each function
// validates, writes (updated_by = the actor, which the DB triggers turn into
// pricing_changes rows), drops the pricing cache and notifies partners exactly as
// the route always did. A failure is `{ ok: false, status, body }` where body is
// the JSON the route returns.
import { geometryWilaya, normalizeGeometry, type ZoneGeometry } from "../geo/zones";
import { canActivate } from "../roles";
import { createNotification } from "../notifications";
import { supabaseAdmin } from "../supabase";
import {
  isPricingKey,
  isWilayaCode,
  legCodes,
  legClassError,
  LEG_KEYS,
  LEG_SERVICE,
  PRICING_FIELDS,
  PRICING_SCHEMAS,
  type PricingKey,
} from "./catalog";
import { isPartnerDealKey, pricingDealCopy, PARTNER_DEAL_KEYS } from "./copy";
import { getPrice, getVehicleClasses, invalidatePricingCache } from "./index";
import { overlaps, type OverrideLike } from "./resolve";
import { defaultClassOf, type VehicleClass } from "./vehicle-classes";

export type Fail = { ok: false; status: 400 | 404 | 409; body: Record<string, unknown> };
const fail = (status: Fail["status"], body: Record<string, unknown>): Fail => ({ ok: false, status, body });

// ─── Shared helpers ──────────────────────────────────────────────────

export type OverrideRow = OverrideLike & {
  note: string | null;
  created_by: string | null;
  updated_by: string | null;
  updated_at: string;
  created_at: string;
};

export const OVERRIDE_COLS =
  "id, key, service, wilaya_code, merchant_id, agent_id, zone_id, tier, value, starts_at, ends_at, note, created_by, updated_by, archived_at, created_at, updated_at";

export function statusOf(o: OverrideLike, now = new Date()): "active" | "scheduled" | "ended" | "archived" {
  if (o.archived_at) return "archived";
  if (o.ends_at && Date.parse(o.ends_at) <= now.getTime()) return "ended";
  if (o.starts_at && Date.parse(o.starts_at) > now.getTime()) return "scheduled";
  return "active";
}

/** Postgres exclusion_violation: the DB's overlap guard (a race the app-level check can't see). */
const isExclusionViolation = (e: { code?: string } | null | undefined) => e?.code === "23P01";
const NIL_UUID = "00000000-0000-0000-0000-000000000000";

/** Live tier codes (the options of `tier` fields; what a tier-valued fee may name). */
export async function liveTierCodes(): Promise<string[]> {
  const { data, error } = await supabaseAdmin
    .from("pricing_tiers")
    .select("code")
    .is("archived_at", null)
    .order("sort_order", { ascending: true });
  if (error) throw new Error(`[pricing] tiers read failed: ${error.message}`);
  return (data ?? []).map((t) => t.code as string);
}

/** A value whose `tier` fields name a tier that isn't live → the error to return, else null. */
export async function tierValueError(
  key: PricingKey,
  value: unknown
): Promise<{ error: string; code: "tier"; details: { path: string; message: string }[] } | null> {
  const fields = PRICING_FIELDS[key].filter((f) => f.unit === "tier");
  if (!fields.length) return null;
  const live = await liveTierCodes();
  const details = fields
    .map((f) => ({ path: f.path, tier: f.path.split(".").reduce<any>((o, p) => o?.[p], value) }))
    .filter((x) => !live.includes(x.tier))
    .map((x) => ({ path: x.path, message: `"${x.tier}" isn't a live tier` }));
  return details.length ? { error: "Unknown or archived tier", code: "tier", details } : null;
}

/** Live (non-archived) classes read from the table, not the 15 s cache: a save right after creating a class must see it. */
export async function liveClassesFresh(opts: { readOnly?: boolean } = {}): Promise<VehicleClass[]> {
  // readOnly (MCP previews): read through the cache without dropping it, so a dry run has no side effect.
  if (!opts.readOnly) invalidatePricingCache();
  return (await getVehicleClasses()).filter((c) => !c.archived);
}

/** The first live override with the same key + scope + overlapping window, if any. */
export async function findConflict(candidate: OverrideLike, exceptId?: string) {
  const { data, error } = await supabaseAdmin
    .from("pricing_overrides")
    .select(OVERRIDE_COLS)
    .eq("key", candidate.key)
    .is("archived_at", null);
  if (error) throw new Error(`[pricing] overlap check failed: ${error.message}`);
  return ((data ?? []) as OverrideRow[]).find((o) => o.id !== exceptId && overlaps(candidate, o)) ?? null;
}

/** Tell the merchant / agent a deal targeting them changed. Best-effort. */
export async function notifyPartner(kind: "created" | "updated" | "archived", o: OverrideRow, staffId: string) {
  const partnerId = o.merchant_id ?? o.agent_id;
  if (!partnerId || !isPartnerDealKey(o.key)) return;
  try {
    invalidatePricingCache();
    const rate = (o.value as { rate?: number })?.rate;
    if (typeof rate !== "number") return;
    // What they fall back to (default, or a looser deal) — the archived one is already excluded.
    const fallback = await getPrice(o.key, {
      wilaya: o.wilaya_code,
      zoneId: o.zone_id ?? null,
      tier: o.tier ?? null,
      merchantId: o.merchant_id,
      agentId: o.agent_id,
    });
    const copy = pricingDealCopy({
      kind,
      key: o.key,
      rate,
      defaultRate: fallback.value.rate,
      startsAt: o.starts_at,
      endsAt: o.ends_at,
    });
    await createNotification({
      userId: partnerId,
      role: PARTNER_DEAL_KEYS[o.key],
      type: "alert",
      title: copy.en.title,
      description: copy.en.description,
      contentEng: copy.en,
      contentFr: copy.fr,
      contentAr: copy.ar,
      payload: { kind: `pricing_deal_${kind}`, key: o.key, override_id: o.id, rate },
      createdBy: staffId,
    });
  } catch (err) {
    console.error("[pricing] partner notification failed", err instanceof Error ? err.message : err);
  }
}

// ─── Defaults (PUT /pricing/admin/defaults/{key}) ────────────────────

/** Schema + tier + class checks of a value for a key. `data` is the parsed value. */
export async function validatePricingValue(
  key: PricingKey,
  value: unknown,
  opts: { readOnly?: boolean } = {}
): Promise<{ ok: true; data: any } | Fail> {
  const parsed = PRICING_SCHEMAS[key].safeParse(value);
  if (!parsed.success) {
    return fail(400, {
      error: "Invalid value",
      details: parsed.error.issues.map((i) => ({ path: i.path.join("."), message: i.message })),
    });
  }
  const tierProblem = await tierValueError(key, parsed.data);
  if (tierProblem) return fail(400, tierProblem);
  const classProblem = legClassError(key, parsed.data, await liveClassesFresh(opts));
  if (classProblem) return fail(400, { error: classProblem, code: "class" });
  return { ok: true, data: parsed.data };
}

export type SettingRow = { key: string; value: unknown; updated_at: string | null; updated_by: string | null };

export async function readDefaultRow(key: PricingKey): Promise<SettingRow | null> {
  const { data } = await supabaseAdmin.from("pricing_settings").select("key, value, updated_at, updated_by").eq("key", key).maybeSingle();
  return (data as SettingRow | null) ?? null;
}

export async function saveDefault(
  key: PricingKey,
  value: unknown,
  staffId: string,
  expectedUpdatedAt?: string | null
): Promise<{ ok: true; saved: SettingRow } | Fail> {
  const v = await validatePricingValue(key, value);
  if (!v.ok) return v;
  const current = await readDefaultRow(key);
  if (expectedUpdatedAt && Date.parse(expectedUpdatedAt) !== Date.parse(current?.updated_at ?? "")) {
    return fail(409, { error: "stale", updated_at: current?.updated_at ?? null });
  }
  const { data: saved, error } = await supabaseAdmin
    .from("pricing_settings")
    .upsert({ key, value: v.data, updated_by: staffId }, { onConflict: "key" })
    .select("key, value, updated_at, updated_by")
    .single();
  if (error || !saved) throw new Error(`[pricing] default write failed: ${error?.message}`);
  invalidatePricingCache();
  return { ok: true, saved: saved as SettingRow };
}

// ─── Overrides (PATCH / DELETE /pricing/admin/overrides/{id}) ────────

export async function readOverride(id: string): Promise<OverrideRow | null> {
  const { data } = await supabaseAdmin.from("pricing_overrides").select(OVERRIDE_COLS).eq("id", id).maybeSingle();
  return (data as OverrideRow | null) ?? null;
}

export type OverridePatch = { value?: unknown; starts_at?: string | null; ends_at?: string | null; note?: string | null };

/** Validate an override edit without writing: the merged value/window the write would store. */
export async function checkOverridePatch(
  before: OverrideRow,
  body: OverridePatch,
  opts: { readOnly?: boolean } = {}
): Promise<{ ok: true; patch: Record<string, unknown>; value: unknown; starts_at: string | null; ends_at: string | null } | Fail> {
  if (before.archived_at) return fail(400, { error: "This deal is archived" });
  if (!isPricingKey(before.key)) return fail(400, { error: "Unknown pricing key" });
  const patch: Record<string, unknown> = {};
  let value = before.value;
  if (body.value !== undefined) {
    const v = await validatePricingValue(before.key, body.value, opts);
    if (!v.ok) return v;
    value = v.data;
    patch.value = value;
  }
  const starts_at = body.starts_at !== undefined ? body.starts_at : before.starts_at;
  const ends_at = body.ends_at !== undefined ? body.ends_at : before.ends_at;
  if (body.starts_at !== undefined) patch.starts_at = starts_at;
  if (body.ends_at !== undefined) patch.ends_at = ends_at;
  if (body.note !== undefined) patch.note = body.note;
  if (starts_at && ends_at && Date.parse(ends_at) <= Date.parse(starts_at)) {
    return fail(400, { error: "ends_at must be after starts_at" });
  }
  const conflict = await findConflict({ ...before, value, starts_at, ends_at }, before.id);
  if (conflict) return fail(409, { error: "overlap", conflict_id: conflict.id });
  return { ok: true, patch, value, starts_at, ends_at };
}

export async function saveOverridePatch(
  id: string,
  body: OverridePatch,
  staffId: string
): Promise<{ ok: true; row: OverrideRow; before: OverrideRow } | Fail> {
  const before = await readOverride(id);
  if (!before) return fail(404, { error: "Override not found" });
  const checked = await checkOverridePatch(before, body);
  if (!checked.ok) return checked;
  const { value, starts_at, ends_at } = checked;
  const { data, error } = await supabaseAdmin
    .from("pricing_overrides")
    .update({ updated_by: staffId, ...checked.patch })
    .eq("id", id)
    .select(OVERRIDE_COLS)
    .single();
  if (isExclusionViolation(error)) {
    const raced = await findConflict({ ...before, value, starts_at, ends_at }, id);
    return fail(409, { error: "overlap", conflict_id: raced?.id ?? NIL_UUID });
  }
  if (error || !data) throw new Error(`[pricing] override update failed: ${error?.message}`);
  const row = data as OverrideRow;

  invalidatePricingCache();
  // A note-only edit changes nothing the partner pays: no notification.
  const sameTime = (a: string | null, b: string | null) => (a ? Date.parse(a) : null) === (b ? Date.parse(b) : null);
  const material =
    JSON.stringify(row.value) !== JSON.stringify(before.value) ||
    !sameTime(row.starts_at, before.starts_at) ||
    !sameTime(row.ends_at, before.ends_at);
  if (material) await notifyPartner("updated", row, staffId);
  return { ok: true, row, before };
}

export async function archiveOverride(id: string, staffId: string): Promise<{ ok: true; row: OverrideRow } | Fail> {
  const before = await readOverride(id);
  if (!before) return fail(404, { error: "Override not found" });
  let row = before;
  if (!before.archived_at) {
    const { data, error } = await supabaseAdmin
      .from("pricing_overrides")
      .update({ archived_at: new Date().toISOString(), updated_by: staffId })
      .eq("id", id)
      .select(OVERRIDE_COLS)
      .single();
    if (error || !data) throw new Error(`[pricing] override archive failed: ${error?.message}`);
    row = data as OverrideRow;
    invalidatePricingCache();
    // "Returns to default" only makes sense for a deal that was in force.
    if (statusOf(before) === "active") await notifyPartner("archived", row, staffId);
  }
  return { ok: true, row };
}

// ─── Zones (PATCH /pricing/admin/zones/{id}) ─────────────────────────

export const ZONE_COLS = "id, name, tier, wilaya_code, geometry, priority, note, archived_at, created_at, updated_at";

export type ZoneRow = {
  id: string;
  name: string;
  tier: string;
  wilaya_code: string | null;
  geometry: ZoneGeometry;
  priority: number;
  note: string | null;
  archived_at: string | null;
  created_at: string;
  updated_at: string;
};

export async function zoneRow(id: string): Promise<ZoneRow | null> {
  const { data, error } = await supabaseAdmin.from("pricing_zones").select(ZONE_COLS).eq("id", id).maybeSingle();
  if (error) throw new Error(`[pricing] zone read failed: ${error.message}`);
  return (data as ZoneRow | null) ?? null;
}

/** A live tier with this code exists? */
export async function liveTier(code: string): Promise<boolean> {
  const { data, error } = await supabaseAdmin.from("pricing_tiers").select("code").eq("code", code).is("archived_at", null).maybeSingle();
  if (error) throw new Error(`[pricing] tier read failed: ${error.message}`);
  return !!data;
}

/** Resolve the wilaya to store: an explicit valid code, else derived from the geometry. */
export function wilayaFor(explicit: string | null | undefined, geometry: ZoneGeometry): { wilaya: string | null } | { error: string } {
  if (explicit != null && explicit !== "") {
    if (!isWilayaCode(explicit)) return { error: "wilaya_code must be one of 1 to 58" };
    return { wilaya: explicit };
  }
  return { wilaya: geometryWilaya(geometry) };
}

export type ZonePatch = {
  name?: string;
  tier?: string;
  priority?: number;
  note?: string | null;
  wilaya_code?: string | null;
  geometry?: unknown;
  expected_updated_at?: string;
};

/** Validate a zone edit against the current row without writing. */
export async function checkZonePatch(
  current: ZoneRow,
  body: ZonePatch
): Promise<{ ok: true; patch: Record<string, unknown> } | Fail> {
  if (current.archived_at) return fail(400, { error: "This zone is archived" });
  if (body.expected_updated_at && Date.parse(body.expected_updated_at) !== Date.parse(current.updated_at)) {
    return fail(409, { error: "stale", updated_at: current.updated_at });
  }
  const patch: Record<string, unknown> = {};
  let geometry = current.geometry;
  if (body.name !== undefined) patch.name = body.name;
  if (body.priority !== undefined) patch.priority = body.priority;
  if (body.note !== undefined) patch.note = body.note;
  if (body.tier !== undefined) {
    if (!(await liveTier(body.tier))) return fail(400, { error: "tier doesn't match a live tier", code: "tier" });
    patch.tier = body.tier;
  }
  if (body.geometry !== undefined) {
    const geo = normalizeGeometry(body.geometry);
    if (!geo.ok) return fail(400, { error: geo.error, code: "geometry" });
    geometry = geo.geometry;
    patch.geometry = geometry;
  }
  // An explicit wilaya wins; a redrawn zone without one is re-derived.
  if (body.wilaya_code !== undefined || body.geometry !== undefined) {
    const w = wilayaFor(body.wilaya_code, geometry);
    if ("error" in w) return fail(400, { error: w.error, code: "wilaya" });
    patch.wilaya_code = w.wilaya;
  }
  return { ok: true, patch };
}

export async function saveZonePatch(id: string, body: ZonePatch, staffId: string): Promise<{ ok: true; row: ZoneRow } | Fail> {
  const current = await zoneRow(id);
  if (!current) return fail(404, { error: "Zone not found" });
  const checked = await checkZonePatch(current, body);
  if (!checked.ok) return checked;
  const { data, error } = await supabaseAdmin
    .from("pricing_zones")
    .update({ updated_by: staffId, ...checked.patch })
    .eq("id", id)
    .select(ZONE_COLS)
    .single();
  if (error || !data) throw new Error(`[pricing] zone update failed: ${error?.message}`);
  invalidatePricingCache();
  return { ok: true, row: data as ZoneRow };
}

// ─── Vehicle classes (PATCH /pricing/admin/vehicle-classes/{code}) ───

export const CLASS_COLS = "code, names, base_vehicle, services, exclusive, enabled, sort_order, note, archived_at, updated_at";

export type ClassRow = {
  code: string;
  names: { en: string; fr: string; ar: string };
  base_vehicle: "bicycle" | "motorcycle" | "car";
  services: ("ride" | "courier" | "store")[];
  exclusive: boolean;
  enabled: boolean;
  sort_order: number;
  note: string | null;
  archived_at: string | null;
  updated_at: string;
};

/** Riders working as this class: assigned to it, or (default classes) unassigned with that base vehicle. */
export async function riderCount(code: string): Promise<number> {
  const assigned = await supabaseAdmin.from("rider_profiles").select("user_id", { count: "exact", head: true }).eq("vehicle_class", code);
  if (assigned.error) throw new Error(`[pricing] rider count failed: ${assigned.error.message}`);
  let n = assigned.count ?? 0;
  if (defaultClassOf(code)) {
    const dflt = await supabaseAdmin
      .from("rider_profiles")
      .select("user_id", { count: "exact", head: true })
      .is("vehicle_class", null)
      .eq("vehicle_type", code);
    if (dflt.error) throw new Error(`[pricing] rider count failed: ${dflt.error.message}`);
    n += dflt.count ?? 0;
  }
  return n;
}

export async function classRow(code: string): Promise<ClassRow | null> {
  const { data, error } = await supabaseAdmin.from("vehicle_classes").select(CLASS_COLS).eq("code", code).maybeSingle();
  if (error) throw new Error(`[pricing] vehicle class read failed: ${error.message}`);
  return (data as ClassRow | null) ?? null;
}

export type ClassPatch = {
  names?: { en: string; fr: string; ar: string };
  base_vehicle?: "bicycle" | "motorcycle" | "car";
  services?: ("ride" | "courier" | "store")[];
  exclusive?: boolean;
  enabled?: boolean;
  sort_order?: number;
  note?: string | null;
  expected_updated_at?: string;
};

export async function checkClassPatch(
  current: ClassRow,
  body: ClassPatch
): Promise<{ ok: true; patch: Record<string, unknown> } | Fail> {
  if (current.archived_at) return fail(400, { error: "This vehicle class is archived" });
  if (body.expected_updated_at && Date.parse(body.expected_updated_at) !== Date.parse(current.updated_at)) {
    return fail(409, { error: "stale", updated_at: current.updated_at });
  }
  // Riders are matched on their base vehicle: changing it under assigned riders would orphan them.
  if (body.base_vehicle && body.base_vehicle !== current.base_vehicle && (await riderCount(current.code)) > 0) {
    return fail(400, { error: "Reassign this class's riders before changing its base vehicle", code: "class" });
  }
  const patch: Record<string, unknown> = {};
  if (body.names !== undefined) patch.names = body.names;
  if (body.base_vehicle !== undefined) patch.base_vehicle = body.base_vehicle;
  if (body.services !== undefined) patch.services = [...new Set(body.services)];
  if (body.exclusive !== undefined) patch.exclusive = body.exclusive;
  if (body.enabled !== undefined) patch.enabled = body.enabled;
  if (body.sort_order !== undefined) patch.sort_order = body.sort_order;
  if (body.note !== undefined) patch.note = body.note;
  return { ok: true, patch };
}

export async function saveClassPatch(code: string, body: ClassPatch, staffId: string): Promise<{ ok: true; row: ClassRow } | Fail> {
  const current = await classRow(code);
  if (!current) return fail(404, { error: "Vehicle class not found" });
  const checked = await checkClassPatch(current, body);
  if (!checked.ok) return checked;
  const { data, error } = await supabaseAdmin
    .from("vehicle_classes")
    .update({ updated_by: staffId, ...checked.patch })
    .eq("code", code)
    .select(CLASS_COLS)
    .single();
  if (error || !data) throw new Error(`[pricing] vehicle class update failed: ${error?.message}`);
  invalidatePricingCache();
  return { ok: true, row: data as ClassRow };
}

/** Live overrides that hold a leg for the class on a service it serves (blocks archiving; also shown in previews). */
export async function classLegOverrideCount(cls: Pick<ClassRow, "code" | "services">): Promise<number> {
  const overrides = await supabaseAdmin.from("pricing_overrides").select("key, value").in("key", [...LEG_KEYS]).is("archived_at", null);
  if (overrides.error) throw new Error(`[pricing] override read failed: ${overrides.error.message}`);
  return (overrides.data ?? []).filter(
    (o) => cls.services.includes(LEG_SERVICE[o.key as (typeof LEG_KEYS)[number]]) && legCodes(o.key as (typeof LEG_KEYS)[number], o.value).includes(cls.code)
  ).length;
}

// ─── Zone archive (DELETE /pricing/admin/zones/{id}) ─────────────────

/** Live (non-archived) overrides that target this zone. */
export async function zoneOverrideCount(id: string): Promise<number> {
  const { data, error } = await supabaseAdmin.from("pricing_overrides").select("zone_id").eq("zone_id", id).is("archived_at", null);
  if (error) throw new Error(`[pricing] override counts failed: ${error.message}`);
  return (data ?? []).length;
}

/** Archive a zone (blocked while live overrides still target it). Already archived = no-op success. */
export async function archiveZone(
  id: string,
  staffId: string
): Promise<{ ok: true; row: ZoneRow; already: boolean } | (Fail & { overrideCount?: number })> {
  const current = await zoneRow(id);
  if (!current) return fail(404, { error: "Zone not found" });
  if (current.archived_at) return { ok: true, row: current, already: true };
  const overrides = await zoneOverrideCount(id);
  if (overrides > 0) {
    return {
      ...fail(409, { error: "Archive or move the overrides targeting this zone first", code: "zone_in_use", override_count: overrides }),
      overrideCount: overrides,
    };
  }
  const { data, error } = await supabaseAdmin
    .from("pricing_zones")
    .update({ archived_at: new Date().toISOString(), updated_by: staffId })
    .eq("id", id)
    .select(ZONE_COLS)
    .single();
  if (error || !data) throw new Error(`[pricing] zone archive failed: ${error?.message}`);
  invalidatePricingCache();
  return { ok: true, row: data as ZoneRow, already: false };
}
