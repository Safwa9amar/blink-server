// The configured fare rates, formula, multiplier, drop-off surcharge and
// service-area switch for a courier / ride, resolved at the PICKUP place
// (surcharge at the DROP-OFF place), plus the `pricing_applied` snapshot to
// store on the order. Quote and create both go through here so the fare shown
// is the fare charged.
import { getClassLegs, getPrice, getPrices, placeContext, pricingPlace, type ClassLeg, type PricingPlace, type PricingValue } from "./index";
import { isNight, surchargeFor, vatOn, type FareFormula } from "./fare";

type LatLng = { lat: number; lng: number };

export type FareConfig<K extends "courier_fare" | "ride_fare"> = {
  /** The best-matching value: its non-leg fields (extra_stop_fee); legs are per class in `legs`. */
  rates: PricingValue<K>;
  /** Enabled classes serving the service with a price here, in display order. */
  legs: ClassLeg[];
  multiplier: number;
  formula: FareFormula;
  /** Drop-off surcharge in DA that applies to this trip (0 when none / same tier). */
  surcharge: number;
  /** Night window, female-rider fee, VAT rate and the recommendation bands. */
  extras: PricingValue<"fare_extras">;
  /** High-traffic rule here (cars only; trafficFor). */
  traffic: PricingValue<"traffic_surcharge">;
  /** The service fee of one request, in DA. */
  serviceFee: number;
  /** false = `service_area` is off for the pickup: quotes are unavailable, creates 400 out_of_service_area. */
  enabled: boolean;
  /** Where the trip starts / ends for pricing. */
  place: PricingPlace;
  dropoffPlace: PricingPlace;
  /** `{ [key]: overrideId | null }` — store as `orders.pricing_applied`. */
  applied: Record<string, string | null>;
  /** `applied` with the fare key pointing at the override that supplied class `code`'s leg. */
  appliedFor: (code: string) => Record<string, string | null>;
};

async function fareConfig<K extends "courier_fare" | "ride_fare">(
  key: K,
  service: "courier" | "ride",
  pickup: LatLng,
  dropoff: LatLng = pickup
): Promise<FareConfig<K>> {
  const [place, dropoffPlace] = await Promise.all([pricingPlace(pickup), pricingPlace(dropoff)]);
  const ctx = { service, ...placeContext(place) };
  const [p, legs, rule] = await Promise.all([
    getPrices([key, "fare_multiplier", "fare_formula", "service_area", "fare_extras", "traffic_surcharge", "service_fee"] as const, ctx),
    getClassLegs(key, ctx),
    // The surcharge is a property of where the rider drops off.
    getPrice("dropoff_surcharge", { service, ...placeContext(dropoffPlace) }),
  ]);
  const applied: Record<string, string | null> = {
    [key]: p[key].overrideId,
    fare_multiplier: p.fare_multiplier.overrideId,
    fare_formula: p.fare_formula.overrideId,
    service_area: p.service_area.overrideId,
    fare_extras: p.fare_extras.overrideId,
    traffic_surcharge: p.traffic_surcharge.overrideId,
    service_fee: p.service_fee.overrideId,
    dropoff_surcharge: rule.overrideId,
  };
  if (place.unzoned) applied.zone_defaults = place.unzonedOverrideId;
  return {
    rates: p[key].value as PricingValue<K>,
    legs,
    appliedFor: (code) => ({ ...applied, [key]: legs.find((l) => l.cls.code === code)?.overrideId ?? applied[key] }),
    multiplier: p.fare_multiplier.value.multiplier,
    formula: p.fare_formula.value,
    surcharge: surchargeFor(rule.value, place.tier, dropoffPlace.tier),
    extras: p.fare_extras.value,
    traffic: p.traffic_surcharge.value,
    serviceFee: p.service_fee.value.amount,
    enabled: p.service_area.value.enabled,
    place,
    dropoffPlace,
    applied,
  };
}

/**
 * What a trip adds to the rates, for the pure fare functions (FareExtras):
 * `at` = when the trip starts (scheduled_at, else now).
 */
export function tripExtras(
  cfg: FareConfig<"courier_fare" | "ride_fare">,
  trip: { at?: string | Date | null; femaleRiderOnly?: boolean; weightKg?: number | null } = {}
) {
  const at = trip.at ? new Date(trip.at) : new Date();
  return {
    formula: cfg.formula,
    surcharge: cfg.surcharge,
    classes: cfg.legs,
    night: isNight(at, cfg.extras),
    traffic: cfg.traffic,
    femaleRiderFee: trip.femaleRiderOnly ? cfg.extras.female_rider_fee : 0,
    weightKg: trip.weightKg ?? 0,
    recommend: cfg.extras,
  };
}

/**
 * What the customer pays on top of a ride / courier fare: VAT on the fare and
 * the service fee (`chargeServiceFee` false = another route of the request carries it).
 */
export function fareCharges(cfg: FareConfig<"courier_fare" | "ride_fare">, fare: number, chargeServiceFee = true) {
  const vat = vatOn(fare, cfg.extras.vat_rate);
  const serviceFee = chargeServiceFee ? cfg.serviceFee : 0;
  return { vat, vat_rate: cfg.extras.vat_rate, service_fee: serviceFee, charges: vat + serviceFee };
}

/** `dropoff` = the LAST drop-off for a multi-stop courier route. */
export const courierFareConfig = (pickup: LatLng, dropoff?: LatLng) => fareConfig("courier_fare", "courier", pickup, dropoff);
export const rideFareConfig = (pickup: LatLng, dropoff?: LatLng) => fareConfig("ride_fare", "ride", pickup, dropoff);

/** The columns that record the pricing place on an order. */
export const placeColumns = (place: PricingPlace) => ({ pricing_zone_id: place.zoneId, pricing_tier: place.tier });
