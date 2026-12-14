// Pure fare arithmetic over a configured rate leg (courier_fare / ride_fare),
// shared by the quote/create flows and the staff preview. The order of
// operations is fixed (spec 2026-10-29-zone-pricing-design.md) and every
// constant comes from the resolved `fare_formula`:
//   raw    = base + metres beyond the included km + drive minutes × per_minute
//            + night premium (charged km × night_per_km, at night)
//            + parcel weight (started kg above free_kg × per_kg)
//            + high traffic (cars) + extra stops + drop-off surcharge
//            + female-rider fee
//   scaled = raw × fare_multiplier        (float noise removed)
//   clamp  = max(min_fare, min(scaled, max_fare))   (max_fare 0 = off)
//   fare   = round_to(clamp, rounding_step, rounding_mode)
// With the seed formula this is exactly today's "round up to 10 DA".
import { PRICING_SEEDS, type PricingValue } from "./catalog";

/** One vehicle's rate (the value shape of courier_fare.bicycle, ride_fare.motorcycle, …). */
export type FareLeg = {
  base: number;
  included_km: number;
  per_km: number;
  max_km: number;
  per_minute?: number;
  /** Extra DA per charged km at night. */
  night_per_km?: number;
  /** Parcel kg carried at no extra, DA per started kg above it, heaviest parcel taken (0 = no limit). */
  free_kg?: number;
  per_kg?: number;
  max_kg?: number;
};
export type FareFormula = PricingValue<"fare_formula">;

export const SEED_FORMULA: FareFormula = PRICING_SEEDS.fare_formula;

export const FARE_STEPS = [
  "base", "distance", "time", "night", "weight", "traffic", "extra_stops", "dropoff_surcharge", "female_rider", "multiplier", "clamp", "rounding",
] as const;
export type FareStep = (typeof FARE_STEPS)[number];
export type FareBreakdown = { fare: number; steps: { step: FareStep; amount: number }[] };

/** Round to the nearest micro-unit: 200 × 1.1 = 220.00000000000003 must not ceil to 230. */
const clean = (n: number) => Math.round(n * 1e6) / 1e6;

/** Round `x` to a multiple of `step`: up = ceil, down = floor, nearest = round. */
export function roundTo(x: number, step: number, mode: FareFormula["rounding_mode"]) {
  const q = clean(x / step);
  const n = mode === "up" ? Math.ceil(q) : mode === "down" ? Math.floor(q) : Math.round(q);
  return clean(n * step);
}

/** Minutes behind the wheel for `km` at `speedKmh` (a duration, not a price). */
export const driveMinutes = (km: number, speedKmh: number) => (km / speedKmh) * 60;

export type FareOpts = {
  stops?: number;
  extraStopFee?: number;
  multiplier?: number;
  formula?: FareFormula;
  /** Drop-off surcharge in DA (already resolved against the pickup/drop-off tiers). */
  surcharge?: number;
  /** The vehicle's speed (formula.speed_kmh[vehicle]); only needed when per_minute > 0. */
  speedKmh?: number;
  /** The trip starts in the night window: the leg's night_per_km applies. */
  night?: boolean;
  /** Parcel weight in kg (courier). */
  weightKg?: number;
  /** High-traffic surcharge in DA, already resolved for this vehicle and distance (trafficFor). */
  traffic?: number;
  /** Female-rider fee in DA (rides the customer asked a female rider for). */
  femaleRiderFee?: number;
};

type ExtrasValue = PricingValue<"fare_extras">;
export const SEED_EXTRAS: ExtrasValue = PRICING_SEEDS.fare_extras;

/** Hour of the day in Algeria (UTC+1, no DST). */
export const algiersHour = (at: Date) => new Date(at.getTime() + 3_600_000).getUTCHours();

/** Is `at` inside the night window? start → end may wrap midnight (22 → 6); equal hours = never. */
export function isNight(at: Date, extras: Pick<ExtrasValue, "night_start_hour" | "night_end_hour"> = SEED_EXTRAS) {
  const { night_start_hour: start, night_end_hour: end } = extras;
  if (start === end) return false;
  const h = algiersHour(at);
  return start < end ? h >= start && h < end : h >= start || h < end;
}

/** DA for a parcel of `kg` on this leg: every started kg above the free ones. */
export function weightFee(leg: FareLeg, kg = 0) {
  const perKg = leg.per_kg ?? 0;
  if (perKg <= 0 || kg <= 0) return 0;
  return Math.ceil(clean(Math.max(0, kg - (leg.free_kg ?? 0)))) * perKg;
}

/** Is a parcel of `kg` too heavy for this leg? (max_kg 0 = no limit) */
export const tooHeavy = (leg: FareLeg, kg = 0) => (leg.max_kg ?? 0) > 0 && kg > (leg.max_kg ?? 0);

/** The high-traffic surcharge of a trip: cars only, `amount` for every full `every_km`. */
export function trafficFor(rule: PricingValue<"traffic_surcharge"> | undefined, baseVehicle: string, km: number) {
  if (!rule?.active || baseVehicle !== "car" || rule.amount <= 0 || rule.every_km <= 0) return 0;
  return Math.floor(clean(km / rule.every_km)) * rule.amount;
}

/** VAT on a fare, in whole DA. */
export const vatOn = (fare: number, rate: number) => Math.round(clean(fare * rate));

/**
 * The vehicle to recommend for a trip of `km` among the available options:
 * bicycle up to recommend_bicycle_max_km, moto up to recommend_motorcycle_max_km,
 * car beyond; when that vehicle isn't offered, the next bigger one, else the next smaller.
 */
export function recommendedVehicle(
  km: number,
  options: readonly { vehicle_type: string; base_vehicle: string; available: boolean }[],
  extras: Pick<ExtrasValue, "recommend_bicycle_max_km" | "recommend_motorcycle_max_km"> = SEED_EXTRAS
): string | null {
  const order = ["bicycle", "motorcycle", "car"];
  const want = km <= extras.recommend_bicycle_max_km ? 0 : km <= extras.recommend_motorcycle_max_km ? 1 : 2;
  const pick = (base: string) => options.find((o) => o.available && o.base_vehicle === base)?.vehicle_type ?? null;
  for (const i of [want, ...[0, 1, 2].filter((i) => i > want), ...[1, 0].filter((i) => i < want)]) {
    const v = pick(order[i]);
    if (v) return v;
  }
  return null;
}

/** The fare plus each step's contribution; the steps sum to the fare. */
export function fareBreakdown(leg: FareLeg, km: number, opts: FareOpts = {}): FareBreakdown {
  const { stops = 1, extraStopFee = 0, multiplier = 1, formula = SEED_FORMULA, surcharge = 0 } = opts;
  const base = leg.base;
  const distance = Math.max(0, km - leg.included_km) * leg.per_km;
  const perMinute = leg.per_minute ?? 0;
  const time = perMinute > 0 && opts.speedKmh ? driveMinutes(km, opts.speedKmh) * perMinute : 0;
  const extraStops = Math.max(0, stops - 1) * extraStopFee;
  const night = opts.night ? Math.max(0, km - leg.included_km) * (leg.night_per_km ?? 0) : 0;
  const weight = weightFee(leg, opts.weightKg);
  const traffic = Math.max(0, opts.traffic ?? 0);
  const female = Math.max(0, opts.femaleRiderFee ?? 0);
  const raw = base + distance + time + night + weight + traffic + extraStops + surcharge + female;
  const scaled = clean(raw * multiplier);
  const clamped = Math.max(formula.min_fare, formula.max_fare > 0 ? Math.min(scaled, formula.max_fare) : scaled);
  const fare = roundTo(clamped, formula.rounding_step, formula.rounding_mode);
  return {
    fare,
    steps: [
      { step: "base", amount: clean(base) },
      { step: "distance", amount: clean(distance) },
      { step: "time", amount: clean(time) },
      { step: "night", amount: clean(night) },
      { step: "weight", amount: clean(weight) },
      { step: "traffic", amount: clean(traffic) },
      { step: "extra_stops", amount: clean(extraStops) },
      { step: "dropoff_surcharge", amount: clean(surcharge) },
      { step: "female_rider", amount: clean(female) },
      { step: "multiplier", amount: clean(scaled - raw) },
      { step: "clamp", amount: clean(clamped - scaled) },
      { step: "rounding", amount: clean(fare - clamped) },
    ],
  };
}

export const legFare = (leg: FareLeg, km: number, opts: FareOpts = {}) => fareBreakdown(leg, km, opts).fare;

/**
 * The drop-off surcharge that applies to a trip: the configured amount, or 0
 * when it only applies on a tier change and the two places share a tier.
 */
export function surchargeFor(
  rule: PricingValue<"dropoff_surcharge">,
  pickupTier: string | null,
  dropoffTier: string | null
): number {
  if (rule.amount <= 0) return 0;
  if (rule.only_when_tier_changes && pickupTier === dropoffTier) return 0;
  return rule.amount;
}
