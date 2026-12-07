import assert from "node:assert/strict";
import { test } from "node:test";
import { toolsForRole, type StaffRole } from "../mcp/registry";
import { ALL_TOOLS } from "../mcp/tools";
import { PRICING_TOOLS } from "../mcp/tools/pricing-admin";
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
  geometryVertexCount,
  inputsFromValues,
  placeSummary,
  sampleQuote,
  summarizeZone,
  withClassEdit,
  type ValuesByService,
} from "../mcp/tools/pricing-admin-core";
import { PRICING_SEEDS } from "./pricing";
import { placeOf } from "./pricing/place";
import { quoteRoute } from "./courier-pricing";
import { quoteRide } from "./ride-pricing";
import { SEED_FORMULA } from "./pricing/fare";
import { toRuntimeZone, type ZoneGeometry } from "./geo/zones";
import { legacyLegs, VEHICLE_CLASS_SEEDS } from "./pricing/vehicle-classes";

const square = (lng: number, lat: number, d = 0.01): ZoneGeometry => ({
  type: "Polygon",
  coordinates: [[[lng, lat], [lng + d, lat], [lng + d, lat + d], [lng, lat + d], [lng, lat]]],
});
const zoneRow = (over: Record<string, unknown> = {}) => ({
  id: "z1", name: "Centre", tier: "urban", wilaya_code: "16", priority: 5, note: null, archived_at: null,
  updated_at: "2026-01-01T00:00:00Z", geometry: square(3.0, 36.7), ...over,
});

const seedValues = (): ValuesByService => {
  const v = { ...PRICING_SEEDS } as any;
  return { ride: v, courier: v };
};
const classes = VEHICLE_CLASS_SEEDS.map((c) => ({ ...c, enabled: !c.exclusive }));

// ─── registration ────────────────────────────────────────────────────
test("pricing-admin tools: registered, unique, short descriptions, roles", () => {
  assert.ok(PRICING_TOOLS.length >= 10);
  for (const t of PRICING_TOOLS) {
    assert.ok(ALL_TOOLS.includes(t), `${t.name} not in ALL_TOOLS`);
    assert.ok(t.description.length <= 300, `${t.name} description ${t.description.length}`);
    if (t.write) assert.ok(t.description.length - " Dry-run unless confirm=true.".length <= 270, t.name);
  }
  assert.equal(new Set(ALL_TOOLS.map((t) => t.name)).size, ALL_TOOLS.length);
});

test("pricing-admin tools: writes are finance_admin only, destructive, with reason + confirm", () => {
  const writes = PRICING_TOOLS.filter((t) => t.write);
  assert.ok(writes.length >= 5);
  for (const t of writes) {
    assert.deepEqual(t.roles, ["finance_admin"], t.name);
    assert.equal(t.write!.destructive, true, t.name);
    assert.ok("reason" in t.input && "confirm" in t.input, t.name);
    assert.match(t.description, /Dry-run unless confirm=true\.$/);
  }
});

test("pricing-admin tools: role visibility", () => {
  const names = (r: StaffRole) => toolsForRole(PRICING_TOOLS, r).map((t) => t.name);
  assert.equal(names("hr_admin").length, 0);
  assert.equal(names("support_admin").length, 0);
  assert.equal(names("super_admin").length, PRICING_TOOLS.length);
  const ops = toolsForRole(PRICING_TOOLS, "ops_admin");
  assert.ok(ops.length > 0 && ops.every((t) => !t.write));
  assert.ok(toolsForRole(PRICING_TOOLS, "commerce_admin").every((t) => !t.write));
  assert.ok(toolsForRole(PRICING_TOOLS, "finance_admin").some((t) => t.write));
});

// ─── zones ───────────────────────────────────────────────────────────
test("summarizeZone: counts vertices, area, bbox; never the raw polygon", () => {
  const s = summarizeZone(zoneRow() as any, 2);
  assert.equal(s.vertex_count, 5);
  assert.equal(s.override_count, 2);
  assert.ok(s.area_km2 > 0.5 && s.area_km2 < 2);
  assert.equal(s.archived, false);
  assert.deepEqual(Object.keys(s).includes("geometry"), false);
  assert.equal(s.bbox.min_lng, 3);
  const multi: ZoneGeometry = { type: "MultiPolygon", coordinates: [square(3, 36).coordinates as any, square(4, 36).coordinates as any].map((c: any) => c) as any };
  assert.equal(geometryVertexCount(multi), 10);
});

test("zone lookup: inside a zone, overlap priority, unzoned fallback", () => {
  const big = toRuntimeZone({ id: "big", name: "Big", tier: "suburban", wilaya_code: "16", priority: 0, geometry: square(3.0, 36.7, 0.1) });
  const small = toRuntimeZone({ id: "small", name: "Small", tier: "urban", wilaya_code: "16", priority: 0, geometry: square(3.02, 36.72, 0.01) });
  const data = { zones: [big, small], tiers: ["urban", "suburban", "rural"], defaults: {}, overrides: [] };
  const inSmall = placeOf({ lat: 36.725, lng: 3.025 }, data);
  assert.equal(inSmall.zoneId, "small"); // smaller area wins at equal priority
  assert.equal(inSmall.tier, "urban");
  const inBig = placeOf({ lat: 36.78, lng: 3.08 }, data);
  assert.equal(inBig.zoneId, "big");
  const outside = placeOf({ lat: 36.2, lng: 2.0 }, data);
  assert.equal(outside.zoneId, null);
  assert.equal(outside.unzoned, true);
  assert.equal(outside.tier, PRICING_SEEDS.zone_defaults.unzoned_tier);
  const hp = toRuntimeZone({ id: "hp", name: "HP", tier: "rural", wilaya_code: "16", priority: 9, geometry: square(3.0, 36.7, 0.1) });
  assert.equal(placeOf({ lat: 36.725, lng: 3.025 }, { ...data, zones: [big, small, hp] }).zoneId, "hp");
  assert.match(placeSummary(inSmall, null).explanation, /Inside zone "Small"/);
  assert.match(placeSummary(outside, null).explanation, /unzoned tier/);
  assert.match(placeSummary({ ...outside, tier: null }, null).explanation, /archived or missing/);
});

// ─── fare simulation ─────────────────────────────────────────────────
const pickup = { lat: 36.75, lng: 3.05 };
const dropoff = { lat: 36.79, lng: 3.1 };

test("fareOptions matches quoteRide / quoteRoute on a fixed config", () => {
  const v = seedValues();
  const rideIn = inputsFromValues(v.ride, "ride", classes);
  const courierIn = inputsFromValues(v.courier, "courier", classes);
  const ride = quoteRide(pickup, dropoff, PRICING_SEEDS.ride_fare, 1, { formula: SEED_FORMULA, classes: legacyLegs("ride_fare", PRICING_SEEDS.ride_fare) });
  const mine = fareOptions("ride", rideIn, { km: ride.distance_km, straightKm: 6 });
  for (const o of ride.options) {
    const m = mine.find((x) => x.vehicle_class === o.vehicle_type)!;
    assert.equal(m.fare, o.fare);
    assert.equal(m.breakdown.reduce((n, s) => n + s.amount, 0), m.fare);
  }
  const courier = quoteRoute(pickup, [dropoff, { lat: 36.8, lng: 3.12 }], PRICING_SEEDS.courier_fare, 1, { formula: SEED_FORMULA, classes: legacyLegs("courier_fare", PRICING_SEEDS.courier_fare) });
  const cm = fareOptions("courier", courierIn, { km: courier.distance_km, stops: 2 });
  for (const o of courier.options) {
    const m = cm.find((x) => x.vehicle_class === o.vehicle_type)!;
    assert.equal(m.fare, o.fare);
    assert.equal(m.available, o.available);
  }
});

test("fareOptions: multiplier, surcharge, availability and class filter", () => {
  const base = inputsFromValues(seedValues().courier, "courier", classes);
  const plain = fareOptions("courier", base, { km: 5 }, "motorcycle")[0];
  const x2 = fareOptions("courier", { ...base, multiplier: 2 }, { km: 5 }, "motorcycle")[0];
  assert.ok(x2.fare > plain.fare);
  const sur = fareOptions("courier", { ...base, surcharge: 100 }, { km: 5 }, "motorcycle")[0];
  assert.ok(sur.fare >= plain.fare + 100);
  assert.equal(fareOptions("courier", base, { km: 5 }, "motorcycle").length, 1);
  assert.equal(fareOptions("courier", { ...base, enabled: false }, { km: 5 })[0].unavailable_reason, "out_of_service_area");
  const far = fareOptions("courier", base, { km: 499 }).find((o) => o.vehicle_class === "bicycle")!;
  assert.equal(far.unavailable_reason, "too_far");
  const ride = inputsFromValues(seedValues().ride, "ride", classes);
  assert.equal(fareOptions("ride", ride, { km: 0.3, straightKm: 0.2 })[0].unavailable_reason, "too_close");
});

test("sampleQuote / examplePair: before/after differ when a fare leg changes", () => {
  const v = seedValues();
  const bumped = { ...PRICING_SEEDS.ride_fare, motorcycle: { ...PRICING_SEEDS.ride_fare.motorcycle!, per_km: PRICING_SEEDS.ride_fare.motorcycle!.per_km + 20 } };
  const after = applyCandidate(v, "ride_fare", bumped, null);
  const pair = examplePair("ride_fare", v, after, classes, PRICING_SEEDS.ride_fare, bumped) as any;
  assert.ok(pair.example_quote_after.ride.motorcycle > pair.example_quote_before.ride.motorcycle);
  assert.equal(pair.example_quote_after.courier.motorcycle, pair.example_quote_before.courier.motorcycle);
  assert.equal(pair.example_quote_before.sample.km, 5);
  // service-scoped candidate leaves the other service alone
  const rideOnly = applyCandidate(v, "ride_fare", bumped, "ride") as any;
  assert.equal(rideOnly.courier.ride_fare, v.courier.ride_fare);
  // disabled exclusive class is not quoted
  const q = sampleQuote(v, classes) as any;
  assert.equal("motorcycle_comfort" in q.ride, false);
});

test("assertTripInput: points, place, and rejects", () => {
  assert.equal(assertTripInput({ pickup, dropoff }), "points");
  assert.equal(assertTripInput({ pickup, km: 4 }), "points");
  assert.equal(assertTripInput({ zone_id: "z", km: 4 }), "place");
  assert.throws(() => assertTripInput({ pickup }), /dropoff point or km/);
  assert.throws(() => assertTripInput({ pickup, dropoff, km: 3 }), /not both/);
  assert.throws(() => assertTripInput({ km: 3 }), /pickup point/);
  assert.throws(() => assertTripInput({ tier: "urban" }), /km/);
});

// ─── write-preview decisions ─────────────────────────────────────────
test("diffPaths / assertChanged", () => {
  const d = diffPaths({ motorcycle: { per_km: 40, base: 100 }, extra_stop_fee: 50 }, { motorcycle: { per_km: 45, base: 100 }, extra_stop_fee: 50 });
  assert.deepEqual(d, [{ path: "motorcycle.per_km", before: 40, after: 45 }]);
  assert.deepEqual(diffPaths({ a: 1 }, { a: 1 }), []);
  assert.equal(diffPaths(1, 2)[0].path, "(value)");
  assert.equal(diffPaths({ a: 1 }, { a: 1, b: 2 })[0].path, "b");
  assert.throws(() => assertChanged([], "the ride_fare default"), /No change/);
  assert.doesNotThrow(() => assertChanged(d, "x"));
});

test("classImpact / withClassEdit", () => {
  assert.deepEqual(classImpact({ enabled: true, services: ["ride", "courier"] }, { enabled: false, services: ["ride", "courier"] }), { removed_from: ["ride", "courier"], added_to: [] });
  assert.deepEqual(classImpact({ enabled: false, services: ["ride"] }, { enabled: true, services: ["ride", "courier"] }), { removed_from: [], added_to: ["ride", "courier"] });
  assert.deepEqual(classImpact({ enabled: true, services: ["ride"] }, { enabled: true, services: ["ride"] }), { removed_from: [], added_to: [] });
  const off = withClassEdit(classes, "motorcycle", { enabled: false });
  const q = sampleQuote(seedValues(), off) as any;
  assert.equal("motorcycle" in q.ride, false);
  assert.equal("motorcycle" in q.courier, false);
  assert.ok("bicycle" in q.courier);
});

test("failMessage / describeScope", () => {
  assert.match(failMessage({ error: "stale" }), /re-read and retry/);
  assert.match(failMessage({ error: "overlap", conflict_id: "abc" }), /abc/);
  assert.match(failMessage({ error: "zone_in_use", override_count: 3 }), /3/);
  assert.match(failMessage({ error: "Invalid value", details: [{ path: "rate", message: "too big" }] }), /rate: too big/);
  assert.equal(describeScope({}), "everyone (no scope)");
  assert.equal(describeScope({ tier: "urban", service: "ride" }), "tier urban, service ride");
});

test("pricing writes guard on the updated_at the confirmed preview showed", async () => {
  const { shownUpdatedAt } = await import("../mcp/tools/pricing-admin");
  assert.equal(shownUpdatedAt({ current: { updated_at: "2026-12-01T10:00:00Z" } }), "2026-12-01T10:00:00Z");
  assert.equal(shownUpdatedAt({ current: { updated_at: null } }), undefined, "no row yet → no guard");
  assert.equal(shownUpdatedAt({}), undefined);
});
