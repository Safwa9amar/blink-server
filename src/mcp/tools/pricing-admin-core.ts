// Pure helpers for the pricing-admin MCP tools: no DB, no clock. Unit-tested in
// src/lib/mcp-pricing-admin.test.ts. The fare arithmetic is the quote endpoints' own
// (fareBreakdown), applied to a resolved config, so a simulated fare is the fare quoted.
import { geometryAreaKm2, geometryBBox, type ZoneGeometry } from "../../lib/geo/zones";
import type { PricingPlace } from "../../lib/pricing/place";
import { fareBreakdown, SEED_FORMULA, type FareFormula, type FareStep } from "../../lib/pricing/fare";
import { feeExample, type FeeExample } from "../../lib/pricing/examples";
import { legsFromValue, type ClassLeg, type VehicleClass } from "../../lib/pricing/vehicle-classes";
import type { PricingKey } from "../../lib/pricing/catalog";

export const FARE_SERVICES = ["ride", "courier"] as const;
export type FareService = (typeof FARE_SERVICES)[number];

// ─── Zones ───────────────────────────────────────────────────────────

export function geometryVertexCount(g: ZoneGeometry): number {
  const polys = g.type === "Polygon" ? [g.coordinates] : g.coordinates;
  return polys.reduce((n, poly) => n + poly.reduce((m, ring) => m + ring.length, 0), 0);
}

export type ZoneLike = {
  id: string;
  name: string;
  tier: string;
  wilaya_code: string | null;
  priority: number;
  note: string | null;
  archived_at: string | null;
  updated_at: string;
  geometry: ZoneGeometry;
};

/** A zone for an AI: name/tier/area/vertex count and a bounding box, never the raw polygon. */
export function summarizeZone(z: ZoneLike, overrideCount: number) {
  const b = geometryBBox(z.geometry);
  const r = (n: number) => Math.round(n * 10000) / 10000;
  return {
    id: z.id,
    name: z.name,
    tier: z.tier,
    wilaya_code: z.wilaya_code,
    priority: z.priority,
    area_km2: Math.round(geometryAreaKm2(z.geometry) * 1000) / 1000,
    vertex_count: geometryVertexCount(z.geometry),
    geometry_type: z.geometry.type,
    bbox: { min_lat: r(b.minLat), max_lat: r(b.maxLat), min_lng: r(b.minLng), max_lng: r(b.maxLng) },
    note: z.note,
    archived: z.archived_at != null,
    override_count: overrideCount,
    updated_at: z.updated_at,
  };
}

export function placeSummary(p: PricingPlace, tier: { names: unknown; color: string } | null) {
  return {
    wilaya_code: p.wilaya,
    zone: p.zoneId ? { id: p.zoneId, name: p.zoneName ?? "" } : null,
    tier: p.tier,
    tier_names: tier?.names ?? null,
    unzoned: p.unzoned,
    explanation: p.zoneId
      ? `Inside zone "${p.zoneName}" (tier ${p.tier}).`
      : p.tier
        ? `Outside every drawn zone: the wilaya's unzoned tier "${p.tier}" applies.`
        : "Outside every drawn zone and the unzoned tier is archived or missing: no tier-scoped override applies.",
  };
}

// ─── Fare simulation ─────────────────────────────────────────────────

/** Everything a fare needs for one service, already resolved for a place. */
export type ServiceFareInputs = {
  legs: ClassLeg[];
  multiplier: number;
  formula: FareFormula;
  /** courier only */
  extraStopFee: number;
  /** Drop-off surcharge that applies (DA). */
  surcharge: number;
  /** false = the pickup is outside the service area. */
  enabled: boolean;
};
export type FareTrip = { km: number; straightKm?: number; stops?: number };
export type FareOption = {
  vehicle_class: string;
  name: string;
  base_vehicle: string;
  fare: number;
  breakdown: { step: FareStep; amount: number }[];
  max_km: number;
  available: boolean;
  unavailable_reason: "out_of_service_area" | "too_close" | "too_far" | null;
};

/** One option per priced class, with the same availability rules as quoteRoute / quoteRide. */
export function fareOptions(service: FareService, inp: ServiceFareInputs, trip: FareTrip, only?: string): FareOption[] {
  const stops = service === "courier" ? trip.stops ?? 1 : 1;
  const straight = trip.straightKm ?? trip.km / inp.formula.road_factor;
  return inp.legs
    .filter((l) => !only || l.cls.code === only)
    .map(({ cls, leg }) => {
      const { fare, steps } = fareBreakdown(leg, trip.km, {
        stops,
        extraStopFee: service === "courier" ? inp.extraStopFee : 0,
        multiplier: inp.multiplier,
        formula: inp.formula,
        surcharge: inp.surcharge,
        speedKmh: inp.formula.speed_kmh[cls.base_vehicle],
      });
      const reason = !inp.enabled
        ? ("out_of_service_area" as const)
        : service === "ride" && straight < inp.formula.min_ride_km
          ? ("too_close" as const)
          : trip.km > leg.max_km
            ? ("too_far" as const)
            : null;
      return {
        vehicle_class: cls.code,
        name: cls.names.en,
        base_vehicle: cls.base_vehicle,
        fare,
        breakdown: steps.filter((s) => s.amount !== 0 || s.step === "base"),
        max_km: leg.max_km,
        available: reason == null,
        unavailable_reason: reason,
      };
    });
}

/** Effective values of every key for one service (what getAllPrices returns, keyed). */
export type ServiceValues = Partial<Record<PricingKey, any>>;
export type ValuesByService = { ride: ServiceValues; courier: ServiceValues };

/** Build fare inputs from effective VALUES (default or override level; the legs come from the value itself). */
export function inputsFromValues(values: ServiceValues, service: FareService, classes: readonly VehicleClass[]): ServiceFareInputs {
  const key = service === "ride" ? "ride_fare" : "courier_fare";
  return {
    legs: legsFromValue(key, values[key], classes),
    multiplier: values.fare_multiplier?.multiplier ?? 1,
    formula: (values.fare_formula as FareFormula | undefined) ?? SEED_FORMULA,
    extraStopFee: values.courier_fare?.extra_stop_fee ?? 0,
    surcharge: 0,
    enabled: values.service_area?.enabled ?? true,
  };
}

/** The values with `key` replaced — for the service the override targets (null = both). */
export function applyCandidate(v: ValuesByService, key: PricingKey, value: unknown, service: string | null): ValuesByService {
  const swap = (s: ServiceValues, svc: FareService): ServiceValues => (service == null || service === svc ? { ...s, [key]: value } : s);
  return { ride: swap(v.ride, "ride"), courier: swap(v.courier, "courier") };
}

/** A sample trip's fares for every priced class on both services. */
export function sampleQuote(v: ValuesByService, classes: readonly VehicleClass[], km = 5, stops = 1) {
  const out: Record<string, unknown> = { sample: { km, courier_stops: stops, currency: "DZD" } };
  for (const svc of FARE_SERVICES) {
    out[svc] = Object.fromEntries(
      fareOptions(svc, inputsFromValues(v[svc], svc, classes), { km, stops }).map((o) => [
        o.vehicle_class,
        o.available ? o.fare : `${o.fare} (${o.unavailable_reason})`,
      ])
    );
  }
  return out;
}

/** Sample quote plus the key's own worked example (e.g. 5% of 10 000 DA = 500) before/after. */
export function examplePair(
  key: PricingKey,
  before: ValuesByService,
  after: ValuesByService,
  classes: readonly VehicleClass[],
  oldValue: unknown,
  newValue: unknown
) {
  const flat = (v: ValuesByService) => ({ ...v.ride, ...v.courier }) as Record<string, unknown>;
  const ex = (value: unknown, v: ValuesByService): FeeExample | null => feeExample(key, value, flat(v) as any);
  return {
    example_quote_before: { ...sampleQuote(before, classes), fee_example: ex(oldValue, before) },
    example_quote_after: { ...sampleQuote(after, classes), fee_example: ex(newValue, after) },
  };
}

// ─── Diffs ───────────────────────────────────────────────────────────

const isObj = (x: unknown): x is Record<string, unknown> => !!x && typeof x === "object" && !Array.isArray(x);

/** Leaf paths that differ: [{ path: "motorcycle.per_km", before: 40, after: 45 }]. */
export function diffPaths(before: unknown, after: unknown, prefix = ""): { path: string; before: unknown; after: unknown }[] {
  if (isObj(before) && isObj(after)) {
    return [...new Set([...Object.keys(before), ...Object.keys(after)])].flatMap((k) =>
      diffPaths(before[k], after[k], prefix ? `${prefix}.${k}` : k)
    );
  }
  return JSON.stringify(before) === JSON.stringify(after) ? [] : [{ path: prefix || "(value)", before, after }];
}

// ─── Write-tool decisions (pure) ─────────────────────────────────────

/** Throws a short message when a default/override edit changes nothing. */
export function assertChanged(changes: unknown[], what: string) {
  if (!changes.length) throw new Error(`No change: ${what} already has these values.`);
}

/** Side-effect lines for a pricing value change on `key`. */
export function valueSideEffects(key: PricingKey, scope: string): string[] {
  const live = ["Every new quote and order created after this reads the new value (pricing cache is dropped immediately).", "Orders already created keep the price they were created with."];
  const fares = key === "courier_fare" || key === "ride_fare" || key === "fare_formula" || key === "fare_multiplier" || key === "store_delivery" || key === "dropoff_surcharge";
  return [`Applies to ${scope}.`, ...live, ...(fares ? ["Customers see the new fare in the app on their next quote."] : []), "A pricing_changes history row is written (actor, before, after)."];
}

export function describeScope(o: {
  service?: string | null;
  wilaya_code?: string | null;
  zone_id?: string | null;
  tier?: string | null;
  merchant_id?: string | null;
  agent_id?: string | null;
}): string {
  const parts = [
    o.merchant_id && `merchant ${o.merchant_id}`,
    o.agent_id && `agent ${o.agent_id}`,
    o.zone_id && `zone ${o.zone_id}`,
    o.tier && `tier ${o.tier}`,
    o.wilaya_code && `wilaya ${o.wilaya_code}`,
    o.service && `service ${o.service}`,
  ].filter(Boolean);
  return parts.length ? parts.join(", ") : "everyone (no scope)";
}

/** What a vehicle-class edit does to quotes. */
export function classImpact(
  before: { enabled: boolean; services: string[] },
  after: { enabled: boolean; services: string[] }
): { removed_from: string[]; added_to: string[] } {
  const live = (c: { enabled: boolean; services: string[] }) => (c.enabled ? c.services : []);
  const b = live(before);
  const a = live(after);
  return { removed_from: b.filter((s) => !a.includes(s)), added_to: a.filter((s) => !b.includes(s)) };
}

/** The classes list with one class swapped for its edited version (for a before/after quote). */
export function withClassEdit(classes: readonly VehicleClass[], code: string, edit: Partial<VehicleClass>): VehicleClass[] {
  return classes.map((c) => (c.code === code ? { ...c, ...edit } : c));
}

/** Same as sampleQuote, from inputs already resolved for a place (zone/tier previews). */
export function sampleQuoteFromInputs(inputs: Record<FareService, ServiceFareInputs>, km = 5, stops = 1) {
  const out: Record<string, unknown> = { sample: { km, courier_stops: stops, currency: "DZD" } };
  for (const svc of FARE_SERVICES) {
    out[svc] = Object.fromEntries(
      fareOptions(svc, inputs[svc], { km, stops }).map((o) => [o.vehicle_class, o.available ? o.fare : `${o.fare} (${o.unavailable_reason})`])
    );
  }
  return out;
}

/** A route's failure body as one short human sentence. */
export function failMessage(body: Record<string, unknown>): string {
  const details = Array.isArray(body.details)
    ? ` (${(body.details as { path: string; message: string }[]).map((d) => `${d.path}: ${d.message}`).join("; ")})`
    : "";
  const map: Record<string, string> = {
    stale: "Someone changed it since you loaded it; re-read and retry.",
    overlap: `Another deal with the same fee + scope already covers that window (conflict ${String(body.conflict_id ?? "")}).`,
    zone_in_use: `Live overrides (${String(body.override_count ?? "?")}) still target this zone; archive or move them first.`,
  };
  const err = String(body.error ?? "Rejected");
  return `${map[err] ?? err}${details}`;
}

/** Trip inputs for simulate_fare: where it is priced and how far. Throws a short message when unusable. */
export function assertTripInput(a: {
  pickup?: unknown;
  dropoff?: unknown;
  km?: number;
  zone_id?: string;
  tier?: string;
}): "points" | "place" {
  if (a.pickup) {
    if (a.dropoff && a.km != null) throw new Error("Give either dropoff or km, not both.");
    if (!a.dropoff && a.km == null) throw new Error("Give a dropoff point or km (road km).");
    return "points";
  }
  if (!a.zone_id && !a.tier) throw new Error("Give a pickup point, or a zone_id / tier to price at.");
  if (a.km == null) throw new Error("Without a pickup point, km (road km) is required.");
  return "place";
}
