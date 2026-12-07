// Zone pricing, vehicle classes and pricing write actions.
// Reads: zones (summaries, never raw polygons), tiers, vehicle classes, the fare config
// resolved at a place, a zone/class-aware fare simulation, overrides (zone/tier aware).
// Writes: mirror src/routes/pricing/{admin,zones,vehicle-classes}.ts through
// src/lib/pricing/admin-writes.ts (same validation, cache drop, audit-by-trigger, partner
// notifications). finance_admin only, like the routes. Zone GEOMETRY and creating zones,
// tiers and classes stay in the dashboard on purpose.
import { z } from "zod";
import { supabaseAdmin } from "../../lib/supabase";
import { haversineKm, routeKm } from "../../lib/courier-pricing";
import { rideKm } from "../../lib/ride-pricing";
import {
  getAllPrices,
  getClassLegs,
  getPrice,
  getPrices,
  getVehicleClasses,
  pricingPlace,
  placeContext,
  PRICING_SEEDS,
  type PricingContext,
  type PricingPlace,
} from "../../lib/pricing";
import { courierFareConfig, rideFareConfig } from "../../lib/pricing/fare-config";
import { isPartnerDealKey } from "../../lib/pricing/copy";
import { isPricingKey, PRICING_KEYS, type PricingKey } from "../../lib/pricing/catalog";
import {
  archiveOverride,
  archiveZone,
  checkClassPatch,
  checkOverridePatch,
  checkZonePatch,
  classRow,
  readDefaultRow,
  readOverride,
  riderCount,
  saveClassPatch,
  saveDefault,
  saveOverridePatch,
  saveZonePatch,
  statusOf,
  validatePricingValue,
  zoneOverrideCount,
  zoneRow,
  ZONE_COLS,
} from "../../lib/pricing/admin-writes";
import { defineTool, defineWriteTool, type ToolDef } from "../registry";
import { limitField, listResult, must, offsetField, page, uuidField } from "./_shared";
import {
  applyCandidate,
  assertChanged,
  assertTripInput,
  classImpact,
  describeScope,
  diffPaths,
  examplePair,
  failMessage,
  fareOptions,
  FARE_SERVICES,
  inputsFromValues,
  placeSummary,
  sampleQuote,
  sampleQuoteFromInputs,
  summarizeZone,
  valueSideEffects,
  withClassEdit,
  type FareService,
  type ServiceFareInputs,
  type ValuesByService,
} from "./pricing-admin-core";

const READ_ROLES = ["commerce_admin", "ops_admin", "finance_admin"] as const;
/** Mirrors writeStaff in src/routes/pricing/*.ts (super_admin always passes). */
const WRITE_ROLES = ["finance_admin"] as const;

type Row = Record<string, any>;
const orThrow = (r: { ok: boolean; body?: Record<string, unknown> }): void => {
  if (!r.ok) throw new Error(failMessage(r.body ?? {}));
};

const EXPECTED_UPDATED_AT_HINT = "Optional, usually omitted: confirming already refuses if the row changed after the preview";

/** The row's updated_at the confirmed preview showed: the write is conditional on it. */
export const shownUpdatedAt = (pv: Record<string, unknown>): string | undefined => {
  const at = (pv.current as { updated_at?: unknown } | undefined)?.updated_at;
  return typeof at === "string" && at ? at : undefined;
};

const latField = z.number().min(-90).max(90);
const lngField = z.number().min(-180).max(180);
const pointField = z.object({ lat: latField, lng: lngField });
const kmField = z.number().positive().max(500);

const fullName = (u?: Row | null) => (u ? [u.first_name, u.last_name].filter(Boolean).join(" ").trim() || null : null);

// ─── Shared resolvers ────────────────────────────────────────────────

/** Place of a point, a zone or a tier (the three ways staff name "where"). */
async function resolvePlace(a: { lat?: number; lng?: number; zone_id?: string; tier?: string; wilaya_code?: string }): Promise<PricingPlace | null> {
  if (a.lat != null && a.lng != null) return pricingPlace({ lat: a.lat, lng: a.lng });
  if (a.zone_id) {
    const z = await zoneRow(a.zone_id);
    if (!z) throw new Error("zone_id doesn't match any zone");
    return { wilaya: z.wilaya_code, zoneId: z.id, zoneName: z.name, tier: z.tier, unzoned: false, unzonedOverrideId: null };
  }
  if (a.tier) return { wilaya: a.wilaya_code ?? null, zoneId: null, zoneName: null, tier: a.tier, unzoned: false, unzonedOverrideId: null };
  return null;
}

/** Fare inputs resolved for a context (per-class legs, as the quote endpoints do). */
async function contextInputs(service: FareService, ctx: PricingContext): Promise<ServiceFareInputs> {
  const key = service === "ride" ? "ride_fare" : "courier_fare";
  const c = { service, ...ctx };
  const [p, legs] = await Promise.all([
    getPrices([key, "fare_multiplier", "fare_formula", "service_area"] as const, c),
    getClassLegs(key, c),
  ]);
  return {
    legs,
    multiplier: p.fare_multiplier.value.multiplier,
    formula: p.fare_formula.value,
    extraStopFee: service === "courier" ? ((p as any).courier_fare?.value?.extra_stop_fee ?? 0) : 0,
    surcharge: 0,
    enabled: p.service_area.value.enabled,
  };
}

async function contextQuote(ctx: PricingContext, km = 5, stops = 1) {
  const [ride, courier] = await Promise.all([contextInputs("ride", ctx), contextInputs("courier", ctx)]);
  return sampleQuoteFromInputs({ ride, courier }, km, stops);
}

/** Effective values of every key for each fare service in a context. */
async function valuesByService(ctx: PricingContext): Promise<ValuesByService> {
  const one = async (service: FareService) => Object.fromEntries((await getAllPrices({ ...ctx, service })).map((p) => [p.key, p.value]));
  const [ride, courier] = await Promise.all([one("ride"), one("courier")]);
  return { ride, courier };
}

async function partnerNames(ids: (string | null | undefined)[]) {
  const unique = [...new Set(ids.filter((i): i is string => !!i))];
  const map = new Map<string, string | null>();
  if (!unique.length) return map;
  const { data } = must(await supabaseAdmin.from("users").select("id, first_name, last_name").in("id", unique));
  for (const u of data as Row[]) map.set(u.id, fullName(u));
  return map;
}

// ─── Reads ───────────────────────────────────────────────────────────

export const listPricingZones = defineTool({
  name: "list_pricing_zones",
  title: "List pricing zones",
  description:
    "Drawn pricing zones with tier, wilaya, priority, area km2, vertex count and bounding box (no raw polygons), plus the tiers and the unzoned tier. Filter by tier, wilaya, name. Geometry is edited in the dashboard.",
  roles: [...READ_ROLES],
  input: {
    tier: z.string().max(24).optional().describe("Tier code, e.g. urban"),
    wilaya_code: z.string().max(8).optional(),
    q: z.string().max(60).optional().describe("Name contains"),
    include_archived: z.boolean().optional(),
    limit: limitField,
    offset: offsetField,
  },
  handler: async (a) => {
    const p = page(a);
    let q = supabaseAdmin.from("pricing_zones").select(ZONE_COLS, { count: "exact" });
    if (!a.include_archived) q = q.is("archived_at", null);
    if (a.tier) q = q.eq("tier", a.tier);
    if (a.wilaya_code) q = q.eq("wilaya_code", a.wilaya_code);
    if (a.q) q = q.ilike("name", `%${a.q.replace(/[%_,()*\\]/g, " ").trim()}%`);
    const { data, count } = must(await q.order("priority", { ascending: false }).order("name", { ascending: true }).range(p.from, p.to));
    const rows = data as unknown as Row[];
    const [ov, tiers, unzoned] = await Promise.all([
      rows.length
        ? supabaseAdmin.from("pricing_overrides").select("zone_id").in("zone_id", rows.map((r) => r.id)).is("archived_at", null)
        : Promise.resolve({ data: [], error: null }),
      supabaseAdmin.from("pricing_tiers").select("code, names, color, sort_order, note, archived_at").order("sort_order", { ascending: true }),
      getPrice("zone_defaults"),
    ]);
    const counts = new Map<string, number>();
    for (const o of (ov.data ?? []) as Row[]) counts.set(o.zone_id, (counts.get(o.zone_id) ?? 0) + 1);
    const items = rows.map((z) => summarizeZone(z as any, counts.get(z.id) ?? 0));
    return {
      data: { ...listResult(items, count, p.offset), tiers: must(tiers).data, unzoned_tier: unzoned.value.unzoned_tier },
      rowCount: items.length,
    };
  },
});

export const lookupPricingZone = defineTool({
  name: "lookup_pricing_zone",
  title: "Which pricing zone is this point in",
  description:
    "Which wilaya, drawn zone and tier a lat/lng falls in (the same lookup quotes use; overlapping zones: highest priority, then smaller area). Outside every zone it returns the wilaya's unzoned tier.",
  roles: [...READ_ROLES],
  input: { lat: latField, lng: lngField },
  handler: async (a) => {
    const place = await pricingPlace({ lat: a.lat, lng: a.lng });
    const tier = place.tier
      ? (await supabaseAdmin.from("pricing_tiers").select("names, color").eq("code", place.tier).maybeSingle()).data
      : null;
    return { data: { point: { lat: a.lat, lng: a.lng }, place: placeSummary(place, tier as any) }, rowCount: 1 };
  },
});

const CLASS_COLS = "code, names, base_vehicle, services, exclusive, enabled, sort_order, note, archived_at, updated_at";
export const listVehicleClasses = defineTool({
  name: "list_vehicle_classes",
  title: "List vehicle classes",
  description:
    "Vehicle classes (Bicycle, Moto, Moto Comfort...): names, base vehicle, services (ride/courier/store), exclusive, enabled, sort order and how many riders work as each. Filter by service or enabled.",
  roles: [...READ_ROLES],
  input: {
    service: z.enum(["ride", "courier", "store"]).optional(),
    enabled: z.boolean().optional(),
    include_archived: z.boolean().optional(),
    limit: limitField,
    offset: offsetField,
  },
  handler: async (a) => {
    const p = page(a);
    let q = supabaseAdmin.from("vehicle_classes").select(CLASS_COLS, { count: "exact" });
    if (!a.include_archived) q = q.is("archived_at", null);
    if (a.service) q = q.contains("services", [a.service]);
    if (a.enabled != null) q = q.eq("enabled", a.enabled);
    const { data, count } = must(await q.order("sort_order", { ascending: true }).order("code", { ascending: true }).range(p.from, p.to));
    const rows = data as unknown as Row[];
    const counts = await Promise.all(rows.map((r) => riderCount(r.code)));
    const items = rows.map((r, i) => ({ ...r, rider_count: counts[i] }));
    return { data: listResult(items, count, p.offset), rowCount: items.length };
  },
});

export const getFareConfig = defineTool({
  name: "get_fare_config",
  title: "Get fare config at a place",
  description:
    "The fare formula as it applies at a place (lat/lng, zone_id or tier): multiplier, formula (rounding, min/max, speeds), service-area switch, drop-off surcharge rule and each vehicle class's rate leg, with the override that supplied it.",
  roles: [...READ_ROLES],
  input: {
    service: z.enum(["ride", "courier"]).optional().describe("Default both"),
    lat: latField.optional(),
    lng: lngField.optional(),
    zone_id: uuidField("Pricing zone id").optional(),
    tier: z.string().max(24).optional(),
    wilaya_code: z.string().max(8).optional().describe("With tier only"),
  },
  handler: async (a) => {
    if ((a.lat == null) !== (a.lng == null)) throw new Error("Give both lat and lng.");
    const place = await resolvePlace(a);
    const ctx = place ? placeContext(place) : {};
    const services = a.service ? [a.service] : [...FARE_SERVICES];
    const out: Record<string, unknown> = {};
    for (const service of services) {
      const key = service === "ride" ? "ride_fare" : "courier_fare";
      const c = { service, ...ctx };
      const [p, legs, rule] = await Promise.all([
        getPrices([key, "fare_multiplier", "fare_formula", "service_area"] as const, c),
        getClassLegs(key, c),
        getPrice("dropoff_surcharge", c),
      ]);
      out[service] = {
        service_enabled: p.service_area.value.enabled,
        multiplier: p.fare_multiplier.value.multiplier,
        formula: p.fare_formula.value,
        extra_stop_fee: service === "courier" ? ((p as any).courier_fare.value.extra_stop_fee ?? 0) : undefined,
        dropoff_surcharge: rule.value,
        classes: legs.map((l) => ({ vehicle_class: l.cls.code, name: l.cls.names.en, base_vehicle: l.cls.base_vehicle, leg: l.leg, source: l.source, override_id: l.overrideId })),
        applied_override_ids: {
          [key]: (p as any)[key].overrideId,
          fare_multiplier: p.fare_multiplier.overrideId,
          fare_formula: p.fare_formula.overrideId,
          service_area: p.service_area.overrideId,
          dropoff_surcharge: rule.overrideId,
        },
      };
    }
    return { data: { place: place ? placeSummary(place, null) : null, currency: "DZD", ...out }, rowCount: services.length };
  },
});

export const simulateFare = defineTool({
  name: "simulate_fare",
  title: "Simulate a ride/courier fare",
  description:
    "Zone and vehicle-class aware fare for a ride or courier, through the same config and fare maths as the quote endpoints. Give pickup + dropoff points, or pickup + km, or zone_id/tier + km. Returns each class's fare, step breakdown and availability.",
  roles: [...READ_ROLES],
  input: {
    service: z.enum(["ride", "courier"]),
    pickup: pointField.optional(),
    dropoff: pointField.optional().describe("Last drop-off for a multi-stop courier"),
    km: kmField.optional().describe("Road km (when no dropoff point)"),
    zone_id: uuidField("Price as if the pickup were in this zone").optional(),
    tier: z.string().max(24).optional().describe("Price at this tier"),
    stops: z.number().int().min(1).max(5).optional().describe("Courier drop-offs, default 1"),
    vehicle_class: z.string().max(40).optional().describe("Only this class"),
  },
  handler: async (a) => {
    const mode = assertTripInput(a);
    const service = a.service;
    const stops = a.stops ?? 1;
    let inputs: ServiceFareInputs;
    let place: PricingPlace | null;
    let km: number;
    let straightKm: number | undefined;
    let applied: Record<string, string | null> = {};
    if (mode === "points") {
      const pickup = a.pickup!;
      const cfg = service === "ride" ? await rideFareConfig(pickup, a.dropoff) : await courierFareConfig(pickup, a.dropoff);
      inputs = {
        legs: cfg.legs,
        multiplier: cfg.multiplier,
        formula: cfg.formula,
        extraStopFee: service === "courier" ? ((cfg.rates as any).extra_stop_fee ?? 0) : 0,
        surcharge: cfg.surcharge,
        enabled: cfg.enabled,
      };
      place = cfg.place;
      applied = cfg.applied;
      if (a.dropoff) {
        km = service === "ride" ? rideKm(pickup, a.dropoff, cfg.formula) : routeKm(pickup, [a.dropoff], cfg.formula);
        straightKm = haversineKm(pickup, a.dropoff);
      } else km = a.km!;
    } else {
      place = await resolvePlace(a);
      inputs = await contextInputs(service, place ? placeContext(place) : {});
      km = a.km!;
    }
    if (a.vehicle_class && !inputs.legs.some((l) => l.cls.code === a.vehicle_class)) {
      throw new Error(`"${a.vehicle_class}" isn't an enabled ${service} class with a price here.`);
    }
    const options = fareOptions(service, inputs, { km, straightKm, stops }, a.vehicle_class);
    return {
      data: {
        service,
        currency: "DZD",
        place: place ? placeSummary(place, null) : null,
        distance_km: km,
        stops: service === "courier" ? stops : 1,
        multiplier: inputs.multiplier,
        dropoff_surcharge: inputs.surcharge,
        service_area_enabled: inputs.enabled,
        options,
        applied_override_ids: applied,
      },
      rowCount: options.length,
    };
  },
});

export const listPricingOverrides = defineTool({
  name: "list_pricing_overrides",
  title: "List pricing overrides",
  description:
    "Pricing overrides (deals) with zone and tier scope, value, window and status; filter by key, zone, tier, wilaya, service or status (default current = active + scheduled). Use the ids with the update/archive override tools.",
  roles: [...READ_ROLES],
  input: {
    key: z.enum(PRICING_KEYS).optional(),
    zone_id: uuidField("Zone id").optional(),
    tier: z.string().max(24).optional(),
    wilaya_code: z.string().max(8).optional(),
    service: z.string().max(24).optional(),
    status: z.enum(["current", "active", "scheduled", "ended", "archived"]).optional(),
    limit: limitField,
    offset: offsetField,
  },
  handler: async (a) => {
    const p = page(a);
    const now = new Date().toISOString();
    const status = a.status ?? "current";
    let q = supabaseAdmin
      .from("pricing_overrides")
      .select("id, key, service, wilaya_code, zone_id, tier, merchant_id, agent_id, value, starts_at, ends_at, note, archived_at, created_at, updated_at", { count: "exact" });
    if (a.key) q = q.eq("key", a.key);
    if (a.zone_id) q = q.eq("zone_id", a.zone_id);
    if (a.tier) q = q.eq("tier", a.tier);
    if (a.wilaya_code) q = q.eq("wilaya_code", a.wilaya_code);
    if (a.service) q = q.eq("service", a.service);
    if (status === "archived") q = q.not("archived_at", "is", null);
    else {
      q = q.is("archived_at", null);
      if (status === "ended") q = q.lte("ends_at", now);
      else q = q.or(`ends_at.is.null,ends_at.gt.${now}`);
      if (status === "active") q = q.or(`starts_at.is.null,starts_at.lte.${now}`);
      if (status === "scheduled") q = q.gt("starts_at", now);
    }
    const { data, count } = must(await q.order("created_at", { ascending: false }).range(p.from, p.to));
    const rows = data as unknown as Row[];
    const zoneIds = [...new Set(rows.map((r) => r.zone_id).filter(Boolean))];
    const [zones, names] = await Promise.all([
      zoneIds.length ? supabaseAdmin.from("pricing_zones").select("id, name").in("id", zoneIds) : Promise.resolve({ data: [] as Row[] }),
      partnerNames(rows.flatMap((r) => [r.merchant_id, r.agent_id])),
    ]);
    const zname = new Map(((zones.data ?? []) as Row[]).map((z) => [z.id, z.name]));
    const items = rows.map(({ merchant_id, agent_id, ...o }) => ({
      ...o,
      merchant_id,
      agent_id,
      status: statusOf(o as any),
      zone_name: o.zone_id ? zname.get(o.zone_id) ?? null : null,
      partner_name: names.get(merchant_id ?? agent_id) ?? null,
    }));
    return { data: listResult(items, count, p.offset), rowCount: items.length };
  },
});

// ─── Writes ──────────────────────────────────────────────────────────

const sampleFields = {
  sample_km: kmField.optional().describe("Road km of the example trip (default 5)"),
};

export const updatePricingDefault = defineWriteTool({
  name: "update_pricing_default",
  title: "Update a pricing default",
  description:
    "Replace the default value of a pricing key (fare legs, multiplier, formula, fees, commissions, surcharge, service area). Preview shows before/after and a sample fare. Affects every new quote and order; overrides still win in their scope.",
  roles: [...WRITE_ROLES],
  destructive: true,
  idempotent: true,
  input: {
    key: z.enum(PRICING_KEYS),
    value: z.record(z.string(), z.unknown()).describe("The FULL new value object for the key (see get_pricing_config / get_fare_config for the shape)"),
    expected_updated_at: z.string().optional().describe(EXPECTED_UPDATED_AT_HINT),
    ...sampleFields,
  },
  preview: async (a) => {
    const key = a.key as PricingKey;
    const v = await validatePricingValue(key, a.value, { readOnly: true });
    orThrow(v);
    const row = await readDefaultRow(key);
    const current = row?.value ?? PRICING_SEEDS[key];
    const changes = diffPaths(current, (v as any).data);
    assertChanged(changes, `the ${key} default`);
    if (a.expected_updated_at && Date.parse(a.expected_updated_at) !== Date.parse(row?.updated_at ?? "")) {
      throw new Error(failMessage({ error: "stale" }));
    }
    const [vbs, classes, ov] = await Promise.all([
      valuesByService({}),
      getVehicleClasses(),
      supabaseAdmin.from("pricing_overrides").select("id", { count: "exact", head: true }).eq("key", key).is("archived_at", null),
    ]);
    const before = applyCandidate(vbs, key, current, null);
    const after = applyCandidate(vbs, key, (v as any).data, null);
    const live = classes.filter((c) => !c.archived);
    const overrides = ov.count ?? 0;
    return {
      current: { key, value: current, updated_at: row?.updated_at ?? null, live_overrides_of_this_key: overrides },
      would: { key, value: (v as any).data },
      changes,
      ...examplePair(key, before, after, live, current, (v as any).data),
      side_effects: [
        ...valueSideEffects(key, "everyone without a more specific override"),
        ...(overrides ? [`${overrides} live override(s) of ${key} keep winning inside their own scope; the examples above are default-level.`] : []),
      ],
    };
  },
  apply: async (a, ctx, pv) => {
    const r = await saveDefault(a.key as PricingKey, a.value, ctx.user.id, a.expected_updated_at ?? shownUpdatedAt(pv));
    orThrow(r);
    const saved = (r as any).saved;
    return { data: { key: saved.key, value: saved.value, updated_at: saved.updated_at }, rowCount: 1 };
  },
});

export const updatePricingOverride = defineWriteTool({
  name: "update_pricing_override",
  title: "Update a pricing override",
  description:
    "Edit an existing override (deal): its value, start/end window or note (scope can't change; archive and recreate for that). Preview shows before/after and a sample fare in its scope. Notifies the merchant/agent of a partner deal.",
  roles: [...WRITE_ROLES],
  destructive: true,
  input: {
    override_id: uuidField("Override id from list_pricing_overrides"),
    value: z.record(z.string(), z.unknown()).optional().describe("FULL new value object"),
    starts_at: z.string().datetime().nullable().optional(),
    ends_at: z.string().datetime().nullable().optional(),
    note: z.string().max(500).nullable().optional(),
    ...sampleFields,
  },
  preview: async (a) => {
    const before = await readOverride(a.override_id);
    if (!before) throw new Error("Override not found");
    const body = { value: a.value, starts_at: a.starts_at, ends_at: a.ends_at, note: a.note };
    const checked = await checkOverridePatch(before, body, { readOnly: true });
    orThrow(checked);
    const c = checked as Extract<typeof checked, { ok: true }>;
    const cur = { value: before.value, starts_at: before.starts_at, ends_at: before.ends_at, note: before.note };
    const next = { value: c.value, starts_at: c.starts_at, ends_at: c.ends_at, note: a.note !== undefined ? a.note : before.note };
    const changes = diffPaths(cur, next);
    assertChanged(changes, "this override");
    const key = before.key as PricingKey;
    const ctx: PricingContext = {
      wilaya: before.wilaya_code,
      zoneId: before.zone_id ?? null,
      tier: before.tier ?? null,
      merchantId: before.merchant_id,
      agentId: before.agent_id,
    };
    const [vbs, classes] = await Promise.all([valuesByService(ctx), getVehicleClasses()]);
    const live = classes.filter((x) => !x.archived);
    const material = changes.some((d) => d.path !== "note");
    const partner = (before.merchant_id || before.agent_id) && isPartnerDealKey(before.key);
    return {
      current: { id: before.id, key, scope: describeScope(before), status: statusOf(before), ...cur },
      would: { id: before.id, key, ...next },
      changes,
      ...examplePair(key, applyCandidate(vbs, key, before.value, before.service), applyCandidate(vbs, key, c.value, before.service), live, before.value, c.value),
      side_effects: [
        ...(material ? valueSideEffects(key, describeScope(before)) : ["Note-only edit: no price change."]),
        ...(statusOf(before) !== "active" ? [`The deal is ${statusOf(before)} now; examples show it while in force.`] : []),
        ...(partner && material ? ["Sends an in-app notification to the merchant/agent that their deal changed."] : []),
      ],
    };
  },
  apply: async (a, ctx) => {
    const r = await saveOverridePatch(a.override_id, { value: a.value, starts_at: a.starts_at, ends_at: a.ends_at, note: a.note }, ctx.user.id);
    orThrow(r);
    const row = (r as any).row;
    return { data: { override_id: row.id, key: row.key, value: row.value, starts_at: row.starts_at, ends_at: row.ends_at, note: row.note }, rowCount: 1 };
  },
});

export const archivePricingOverride = defineWriteTool({
  name: "archive_pricing_override",
  title: "Archive a pricing override",
  description:
    "End an override (deal) now: the price falls back to the default or a looser deal. Preview shows the value it stops applying and a sample fare before/after. Notifies the merchant/agent when it was in force.",
  roles: [...WRITE_ROLES],
  destructive: true,
  idempotent: true,
  input: { override_id: uuidField("Override id from list_pricing_overrides"), ...sampleFields },
  preview: async (a) => {
    const o = await readOverride(a.override_id);
    if (!o) throw new Error("Override not found");
    if (o.archived_at) throw new Error("This override is already archived.");
    const key = o.key as PricingKey;
    const ctx: PricingContext = { wilaya: o.wilaya_code, zoneId: o.zone_id ?? null, tier: o.tier ?? null, merchantId: o.merchant_id, agentId: o.agent_id };
    const [vbs, classes, def] = await Promise.all([valuesByService(ctx), getVehicleClasses(), readDefaultRow(key)]);
    const fallback = def?.value ?? PRICING_SEEDS[key];
    const status = statusOf(o);
    const partner = (o.merchant_id || o.agent_id) && isPartnerDealKey(o.key);
    return {
      current: { id: o.id, key, scope: describeScope(o), status, value: o.value, starts_at: o.starts_at, ends_at: o.ends_at, note: o.note },
      would: { archived: true, falls_back_to: "the default (or a looser override in its scope)", default_value: fallback },
      ...examplePair(key, applyCandidate(vbs, key, o.value, o.service), applyCandidate(vbs, key, fallback, o.service), classes.filter((c) => !c.archived), o.value, fallback),
      side_effects: [
        ...valueSideEffects(key, describeScope(o)),
        ...(status !== "active" ? [`The deal is ${status}: archiving changes no live price.`] : []),
        ...(partner && status === "active" ? ["Sends an in-app notification to the merchant/agent that their deal ended."] : []),
      ],
    };
  },
  apply: async (a, ctx) => {
    const r = await archiveOverride(a.override_id, ctx.user.id);
    orThrow(r);
    const row = (r as any).row;
    return { data: { override_id: row.id, key: row.key, archived_at: row.archived_at }, rowCount: 1 };
  },
});

const zonePatchOf = (a: { name?: string; tier?: string; priority?: number; note?: string | null }) => {
  const p: Record<string, unknown> = {};
  for (const k of ["name", "tier", "priority", "note"] as const) if (a[k] !== undefined) p[k] = a[k];
  return p;
};

export const updatePricingZone = defineWriteTool({
  name: "update_pricing_zone",
  title: "Update a pricing zone",
  description:
    "Change a zone's tier, name, priority or note (not its polygon: draw/redraw in the dashboard). A tier change re-prices every trip starting there; preview shows sample fares before/after in that zone.",
  roles: [...WRITE_ROLES],
  destructive: true,
  input: {
    zone_id: uuidField("Zone id from list_pricing_zones"),
    tier: z.string().max(24).optional().describe("Live tier code"),
    name: z.string().trim().min(1).max(80).optional(),
    priority: z.number().int().min(0).max(1000).optional().describe("Higher wins where zones overlap"),
    note: z.string().max(500).nullable().optional(),
    expected_updated_at: z.string().optional().describe(EXPECTED_UPDATED_AT_HINT),
    ...sampleFields,
  },
  preview: async (a) => {
    const z = await zoneRow(a.zone_id);
    if (!z) throw new Error("Zone not found");
    const checked = await checkZonePatch(z, { ...zonePatchOf(a), expected_updated_at: a.expected_updated_at });
    orThrow(checked);
    const next = { ...z, ...(checked as any).patch };
    const pick = (r: Row) => ({ name: r.name, tier: r.tier, priority: r.priority, note: r.note });
    const changes = diffPaths(pick(z), pick(next));
    assertChanged(changes, `zone "${z.name}"`);
    const tierChanged = next.tier !== z.tier;
    const base = { wilaya: z.wilaya_code, zoneId: z.id };
    const km = a.sample_km ?? 5;
    const [qb, qa, overrides] = await Promise.all([
      contextQuote({ ...base, tier: z.tier }, km),
      tierChanged ? contextQuote({ ...base, tier: next.tier }, km) : Promise.resolve(null),
      zoneOverrideCount(z.id),
    ]);
    return {
      current: { id: z.id, ...pick(z), wilaya_code: z.wilaya_code, updated_at: z.updated_at },
      would: { id: z.id, ...pick(next) },
      changes,
      example_quote_before: qb,
      example_quote_after: qa ?? { ...qb, note: "Tier unchanged: fares in this zone do not change." },
      side_effects: [
        ...(tierChanged ? ["Every new quote and order starting in this zone is priced at the new tier (pricing cache dropped immediately).", "Orders already created keep their price."] : []),
        ...(changes.some((c) => c.path === "priority") ? ["Priority decides which zone wins where zones overlap; points in overlaps may change tier."] : []),
        ...(overrides ? [`${overrides} live override(s) target this zone directly and are unaffected.`] : []),
        "A pricing_changes history row is written.",
      ],
    };
  },
  apply: async (a, ctx, pv) => {
    const r = await saveZonePatchForTool({ ...a, expected_updated_at: a.expected_updated_at ?? shownUpdatedAt(pv) }, ctx.user.id);
    return { data: { zone_id: r.id, name: r.name, tier: r.tier, priority: r.priority, note: r.note, updated_at: r.updated_at }, rowCount: 1 };
  },
});

async function saveZonePatchForTool(a: Parameters<typeof zonePatchOf>[0] & { zone_id: string; expected_updated_at?: string }, actor: string) {
  const r = await saveZonePatch(a.zone_id, { ...zonePatchOf(a), expected_updated_at: a.expected_updated_at }, actor);
  orThrow(r);
  return (r as any).row as Row;
}

export const archivePricingZone = defineWriteTool({
  name: "archive_pricing_zone",
  title: "Archive a pricing zone",
  description:
    "Retire a zone: its area falls back to a containing zone or the wilaya's unzoned tier. Blocked while live overrides target it. Preview shows sample fares before/after (assumes no other zone covers the area).",
  roles: [...WRITE_ROLES],
  destructive: true,
  idempotent: true,
  input: { zone_id: uuidField("Zone id from list_pricing_zones"), ...sampleFields },
  preview: async (a) => {
    const z = await zoneRow(a.zone_id);
    if (!z) throw new Error("Zone not found");
    if (z.archived_at) throw new Error("This zone is already archived.");
    const overrides = await zoneOverrideCount(z.id);
    if (overrides > 0) throw new Error(failMessage({ error: "zone_in_use", override_count: overrides }));
    const unzoned = (await getPrice("zone_defaults", { wilaya: z.wilaya_code })).value.unzoned_tier;
    const km = a.sample_km ?? 5;
    const [qb, qa] = await Promise.all([
      contextQuote({ wilaya: z.wilaya_code, zoneId: z.id, tier: z.tier }, km),
      contextQuote({ wilaya: z.wilaya_code, zoneId: null, tier: unzoned }, km),
    ]);
    return {
      current: { id: z.id, name: z.name, tier: z.tier, wilaya_code: z.wilaya_code, priority: z.priority },
      would: { archived: true, falls_back_to_tier: unzoned },
      example_quote_before: qb,
      example_quote_after: qa,
      side_effects: [
        `New quotes from this area use the unzoned tier "${unzoned}" unless another zone covers it.`,
        "Orders already created keep their price.",
        "A pricing_changes history row is written.",
      ],
    };
  },
  apply: async (a, ctx) => {
    const r = await archiveZone(a.zone_id, ctx.user.id);
    orThrow(r);
    const row = (r as any).row as Row;
    return { data: { zone_id: row.id, name: row.name, archived_at: row.archived_at }, rowCount: 1 };
  },
});

export const updateVehicleClass = defineWriteTool({
  name: "update_vehicle_class",
  title: "Update a vehicle class",
  description:
    "Enable/disable a vehicle class or change its names, services, exclusive flag, sort order or note (not its base vehicle). Disabling removes it from new quotes. Preview shows sample fares before/after and the riders on it.",
  roles: [...WRITE_ROLES],
  destructive: true,
  input: {
    code: z.string().max(40).describe("Class code from list_vehicle_classes"),
    enabled: z.boolean().optional(),
    names: z.object({ en: z.string().min(1).max(40), fr: z.string().min(1).max(40), ar: z.string().min(1).max(40) }).optional(),
    services: z.array(z.enum(["ride", "courier", "store"])).min(1).optional(),
    exclusive: z.boolean().optional(),
    sort_order: z.number().int().min(0).max(1000).optional(),
    note: z.string().max(500).nullable().optional(),
    expected_updated_at: z.string().optional().describe(EXPECTED_UPDATED_AT_HINT),
    ...sampleFields,
  },
  preview: async (a) => {
    const c = await classRow(a.code);
    if (!c) throw new Error("Vehicle class not found");
    const body = {
      enabled: a.enabled, names: a.names, services: a.services, exclusive: a.exclusive, sort_order: a.sort_order, note: a.note,
      expected_updated_at: a.expected_updated_at,
    };
    const checked = await checkClassPatch(c, body);
    orThrow(checked);
    const next = { ...c, ...(checked as any).patch };
    const pick = (r: Row) => ({ enabled: r.enabled, names: r.names, services: r.services, exclusive: r.exclusive, sort_order: r.sort_order, note: r.note });
    const changes = diffPaths(pick(c), pick(next));
    assertChanged(changes, `class "${c.code}"`);
    const [classes, vbs, riders] = await Promise.all([getVehicleClasses(), valuesByService({}), riderCount(c.code)]);
    const km = a.sample_km ?? 5;
    const beforeClasses = classes.filter((x) => !x.archived);
    const afterClasses = withClassEdit(beforeClasses, c.code, next as any);
    const impact = classImpact(c, next);
    const unpriced = impact.added_to.filter((s) => (s === "ride" || s === "courier") && !fareOptions(s, inputsFromValues(vbs[s], s, afterClasses), { km }, c.code).length);
    return {
      current: { code: c.code, base_vehicle: c.base_vehicle, rider_count: riders, ...pick(c), updated_at: c.updated_at },
      would: { code: c.code, ...pick(next) },
      changes,
      quote_impact: impact,
      example_quote_before: sampleQuote(vbs, beforeClasses, km),
      example_quote_after: sampleQuote(vbs, afterClasses, km),
      side_effects: [
        ...(impact.removed_from.length ? [`Stops being offered for new ${impact.removed_from.join(", ")} quotes; open orders keep their class.`] : []),
        ...(impact.added_to.length ? [`Starts being offered for new ${impact.added_to.join(", ")} quotes where it has a price (the app must support the class).`] : []),
        ...(unpriced.length ? [`No ${unpriced.join("/")} price is configured for this class: it won't appear until a fare leg is set.`] : []),
        ...(riders && (impact.removed_from.length || changes.some((d) => d.path === "exclusive")) ? [`${riders} rider(s) work as this class and are matched by it.`] : []),
        "A pricing_changes history row is written.",
      ],
    };
  },
  apply: async (a, ctx, pv) => {
    const r = await saveClassPatch(
      a.code,
      {
        enabled: a.enabled,
        names: a.names,
        services: a.services,
        exclusive: a.exclusive,
        sort_order: a.sort_order,
        note: a.note,
        expected_updated_at: a.expected_updated_at ?? shownUpdatedAt(pv),
      },
      ctx.user.id
    );
    orThrow(r);
    const row = (r as any).row as Row;
    return { data: { code: row.code, enabled: row.enabled, services: row.services, exclusive: row.exclusive, sort_order: row.sort_order, updated_at: row.updated_at }, rowCount: 1 };
  },
});

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const PRICING_TOOLS: ToolDef<any>[] = [
  listPricingZones,
  lookupPricingZone,
  listVehicleClasses,
  getFareConfig,
  simulateFare,
  listPricingOverrides,
  updatePricingDefault,
  updatePricingOverride,
  archivePricingOverride,
  updatePricingZone,
  archivePricingZone,
  updateVehicleClass,
];
