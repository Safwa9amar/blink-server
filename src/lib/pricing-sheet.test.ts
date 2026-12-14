import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { haversineKm, quoteRoute, routeKm } from "./courier-pricing";
import { PRICING_SEEDS } from "./pricing/catalog";
import {
  FARE_STEPS,
  fareBreakdown,
  isNight,
  recommendedVehicle,
  tooHeavy,
  trafficFor,
  vatOn,
  weightFee,
  type FareLeg,
} from "./pricing/fare";
import { simulate, type SimPrices } from "./pricing/simulate";
import { rideFare } from "./ride-pricing";

const RIDE = PRICING_SEEDS.ride_fare;
const COURIER = PRICING_SEEDS.courier_fare;
const EXTRAS = PRICING_SEEDS.fare_extras;

// Algeria is UTC+1 all year: 21:00Z is 22:00 in Algiers.
const at = (utcH: number, utcM = 0) => new Date(Date.UTC(2026, 0, 15, utcH, utcM));

describe("isNight", () => {
  it("is the 22 → 6 window in Algeria time (UTC+1)", () => {
    assert.equal(isNight(at(20, 59)), false, "21:59 Algiers");
    assert.equal(isNight(at(21, 0)), true, "22:00 Algiers");
    assert.equal(isNight(at(23, 30)), true, "00:30 Algiers, next local day");
    assert.equal(isNight(at(4, 59)), true, "05:59 Algiers");
    assert.equal(isNight(at(5, 0)), false, "06:00 Algiers");
    assert.equal(isNight(at(11, 0)), false, "noon");
  });

  it("wraps around midnight only when start > end", () => {
    assert.equal(isNight(at(0), { night_start_hour: 22, night_end_hour: 6 }), true);
    // A same-day window: 6 → 22 is the day, so midnight and noon swap.
    const day = { night_start_hour: 6, night_end_hour: 22 };
    assert.equal(isNight(at(11), day), true, "12:00 Algiers");
    assert.equal(isNight(at(0), day), false, "01:00 Algiers is before 6");
    assert.equal(isNight(at(21, 0), day), false, "22:00 Algiers is the end, exclusive");
  });

  it("equal start and end hour = never night", () => {
    for (const h of [0, 3, 12, 20, 23]) assert.equal(isNight(at(h), { night_start_hour: 22, night_end_hour: 22 }), false);
    assert.equal(isNight(at(0), { night_start_hour: 0, night_end_hour: 0 }), false);
  });

  it("uses the seed window by default", () => {
    assert.equal(EXTRAS.night_start_hour, 22);
    assert.equal(EXTRAS.night_end_hour, 6);
  });
});

describe("weightFee / tooHeavy", () => {
  const leg: FareLeg = { ...COURIER.motorcycle, free_kg: 2, per_kg: 20, max_kg: 5 };

  it("charges every started kg above free_kg", () => {
    assert.equal(weightFee(leg, 0), 0);
    assert.equal(weightFee(leg, 1), 0);
    assert.equal(weightFee(leg, 2), 0, "exactly the free kilos");
    assert.equal(weightFee(leg, 2.1), 20, "a started kg counts as a full one");
    assert.equal(weightFee(leg, 3), 20);
    assert.equal(weightFee(leg, 4.5), 60);
    assert.equal(weightFee(leg, 5), 60);
  });

  it("is 0 without per_kg or without a weight", () => {
    assert.equal(weightFee({ ...leg, per_kg: 0 }, 4), 0);
    assert.equal(weightFee(leg), 0);
    assert.equal(weightFee(leg, -3), 0);
    assert.equal(weightFee({ base: 0, included_km: 0, per_km: 20, max_km: 40 }, 4), 0, "legacy legs have no weight fields");
  });

  it("tooHeavy: max_kg 0 = no limit, the limit itself is allowed", () => {
    assert.equal(tooHeavy({ ...leg, max_kg: 0 }, 500), false);
    assert.equal(tooHeavy(leg, 5), false, "inclusive limit");
    assert.equal(tooHeavy(leg, 5.01), true);
    assert.equal(tooHeavy(leg, 0), false);
    assert.equal(tooHeavy(leg), false);
    assert.equal(tooHeavy({ base: 0, included_km: 0, per_km: 20, max_km: 40 }, 99), false);
  });

  it("the seeds: bicycle takes 3 kg, moto 5 kg, car no limit", () => {
    assert.equal(tooHeavy(COURIER.bicycle, 3), false);
    assert.equal(tooHeavy(COURIER.bicycle, 4), true);
    assert.equal(tooHeavy(COURIER.motorcycle, 5), false);
    assert.equal(tooHeavy(COURIER.motorcycle, 6), true);
    assert.equal(tooHeavy(COURIER.car as FareLeg, 200), false);
  });
});

describe("trafficFor", () => {
  const on = { active: true, amount: 10, every_km: 3 };

  it("is amount × floor(km / every_km), for cars only", () => {
    assert.equal(trafficFor(on, "car", 2.9), 0);
    assert.equal(trafficFor(on, "car", 3), 10);
    assert.equal(trafficFor(on, "car", 8.9), 20);
    assert.equal(trafficFor(on, "car", 9), 30);
    assert.equal(trafficFor(on, "motorcycle", 9), 0);
    assert.equal(trafficFor(on, "bicycle", 9), 0);
  });

  it("is 0 while inactive, absent or degenerate", () => {
    assert.equal(trafficFor({ ...on, active: false }, "car", 30), 0);
    assert.equal(trafficFor(undefined, "car", 30), 0);
    assert.equal(trafficFor({ ...on, amount: 0 }, "car", 30), 0);
    assert.equal(trafficFor({ ...on, every_km: 0 }, "car", 30), 0);
    assert.equal(trafficFor(PRICING_SEEDS.traffic_surcharge, "car", 30), 0, "off by default");
  });
});

describe("vatOn", () => {
  it("is the rate on the fare in whole DA", () => {
    assert.equal(vatOn(100, 0.19), 19);
    assert.equal(vatOn(600, 0.19), 114);
    assert.equal(vatOn(10, 0.19), 2, "1.9 rounds to 2");
    assert.equal(vatOn(250, 0.19), 48, "47.5 rounds half up");
    assert.equal(vatOn(0, 0.19), 0);
    assert.equal(vatOn(100, 0), 0);
  });
});

describe("recommendedVehicle", () => {
  const opt = (vehicle_type: string, base_vehicle: string, available = true) => ({ vehicle_type, base_vehicle, available });
  const all = [opt("bicycle", "bicycle"), opt("motorcycle", "motorcycle"), opt("car", "car")];

  it("bicycle up to 5 km, motorcycle up to 15 km, car beyond", () => {
    assert.equal(recommendedVehicle(0.5, all), "bicycle");
    assert.equal(recommendedVehicle(5, all), "bicycle");
    assert.equal(recommendedVehicle(5.1, all), "motorcycle");
    assert.equal(recommendedVehicle(15, all), "motorcycle");
    assert.equal(recommendedVehicle(15.1, all), "car");
    assert.equal(recommendedVehicle(40, all), "car");
  });

  it("takes the bands from the extras", () => {
    const wide = { recommend_bicycle_max_km: 8, recommend_motorcycle_max_km: 30 };
    assert.equal(recommendedVehicle(7, all, wide), "bicycle");
    assert.equal(recommendedVehicle(25, all, wide), "motorcycle");
    assert.equal(recommendedVehicle(31, all, wide), "car");
  });

  it("falls back to the next bigger vehicle, then the next smaller", () => {
    const noBike = [opt("bicycle", "bicycle", false), opt("motorcycle", "motorcycle"), opt("car", "car")];
    assert.equal(recommendedVehicle(3, noBike), "motorcycle");
    assert.equal(recommendedVehicle(3, [opt("car", "car")]), "car");
    const noMoto = [opt("bicycle", "bicycle"), opt("car", "car")];
    assert.equal(recommendedVehicle(10, noMoto), "car", "bigger first");
    assert.equal(recommendedVehicle(10, [opt("bicycle", "bicycle"), opt("motorcycle", "motorcycle", false)]), "bicycle");
    const noCar = [opt("bicycle", "bicycle"), opt("motorcycle", "motorcycle")];
    assert.equal(recommendedVehicle(30, noCar), "motorcycle", "smaller, nearest first");
    assert.equal(recommendedVehicle(30, [opt("bicycle", "bicycle")]), "bicycle");
  });

  it("returns the class code of the matching base vehicle", () => {
    const rides = [opt("motorcycle_comfort", "motorcycle"), opt("car", "car")];
    assert.equal(recommendedVehicle(10, rides), "motorcycle_comfort");
  });

  it("is null when nothing is available", () => {
    assert.equal(recommendedVehicle(5, []), null);
    assert.equal(recommendedVehicle(5, [opt("car", "car", false)]), null);
  });
});

describe("fareBreakdown: night / weight / traffic / female steps", () => {
  const leg: FareLeg = { base: 0, included_km: 0, per_km: 20, max_km: 40, night_per_km: 15, free_kg: 2, per_kg: 20, max_kg: 5 };
  const stepOf = (b: ReturnType<typeof fareBreakdown>, step: string) => b.steps.find((s) => s.step === step)!.amount;
  const total = (b: ReturnType<typeof fareBreakdown>) => b.steps.reduce((n, s) => n + s.amount, 0);

  it("lists every step in the documented order", () => {
    assert.deepEqual(
      fareBreakdown(leg, 5).steps.map((s) => s.step),
      ["base", "distance", "time", "night", "weight", "traffic", "extra_stops", "dropoff_surcharge", "female_rider", "multiplier", "clamp", "rounding"]
    );
    assert.deepEqual([...FARE_STEPS], fareBreakdown(leg, 5).steps.map((s) => s.step));
  });

  it("night adds night_per_km on the charged km, only when night", () => {
    assert.equal(stepOf(fareBreakdown(leg, 5), "night"), 0);
    const b = fareBreakdown(leg, 5, { night: true });
    assert.equal(stepOf(b, "night"), 75);
    assert.equal(b.fare, 180);
    // included km are free of the night premium too
    assert.equal(stepOf(fareBreakdown({ ...leg, included_km: 2 }, 5, { night: true }), "night"), 45);
  });

  it("weight adds the started kg above free_kg", () => {
    const b = fareBreakdown(leg, 5, { weightKg: 4.5 });
    assert.equal(stepOf(b, "weight"), 60);
    assert.equal(b.fare, 160);
  });

  it("female rider and traffic come in as their own steps", () => {
    const b = fareBreakdown(leg, 5, { femaleRiderFee: 50, traffic: 10 });
    assert.equal(stepOf(b, "female_rider"), 50);
    assert.equal(stepOf(b, "traffic"), 10);
    assert.equal(b.fare, 160);
  });

  it("the steps sum to the fare with everything on, a multiplier and rounding", () => {
    const cases = [
      { km: 5, opts: { night: true, weightKg: 4.5, femaleRiderFee: 50, traffic: 10, multiplier: 1.1, stops: 3, extraStopFee: 60, surcharge: 30 } },
      { km: 7.3, opts: { night: true, weightKg: 2.5, multiplier: 0.9 } },
      { km: 0, opts: { femaleRiderFee: 50 } },
      { km: 12.7, opts: { weightKg: 3, traffic: 40 } },
    ];
    for (const c of cases) {
      const b = fareBreakdown(leg, c.km, c.opts);
      assert.ok(Math.abs(total(b) - b.fare) < 1e-6, `${c.km} km: ${total(b)} vs ${b.fare}`);
      assert.equal(b.fare % 10, 0, "rounded to the 10 DA step");
    }
  });
});

describe("the price sheet at the seeds", () => {
  it("a 5 km motorcycle ride is 100 DA by day and 180 DA at night", () => {
    assert.equal(rideFare("motorcycle", 5, RIDE), 100);
    // 5 × (20 + 15) = 175 → rounds up to 180
    assert.equal(rideFare("motorcycle", 5, RIDE, 1, { night: true }), 180);
  });

  it("a 20 km car ride is 600 DA by day", () => {
    assert.equal(rideFare("car", 20, RIDE), 600);
  });

  it("the female-rider fee is added to the fare", () => {
    assert.equal(rideFare("motorcycle", 5, RIDE, 1, { femaleRiderFee: EXTRAS.female_rider_fee }), 150);
  });

  it("the traffic surcharge only reaches cars, and only once active", () => {
    const traffic = { ...PRICING_SEEDS.traffic_surcharge, active: true };
    assert.equal(rideFare("car", 9, RIDE, 1, { traffic }), 300, "9 × 30 + 3 × 10");
    assert.equal(rideFare("motorcycle", 9, RIDE, 1, { traffic }), 180);
    assert.equal(rideFare("car", 9, RIDE), 270);
  });
});

describe("quoteRoute: parcel weight and the recommended vehicle", () => {
  const GRANDE_POSTE = { lat: 36.7731, lng: 3.0596 };
  const HYDRA = { lat: 36.7445, lng: 3.0283 }; // ~5.6 road km

  it("marks a 4 kg parcel too_heavy on the bicycle only", () => {
    const { options } = quoteRoute(GRANDE_POSTE, [HYDRA], COURIER, 1, { weightKg: 4 });
    const bike = options.find((o) => o.vehicle_type === "bicycle")!;
    assert.equal(bike.available, false);
    assert.equal(bike.unavailable_reason, "too_heavy");
    for (const v of ["motorcycle", "car"]) {
      const o = options.find((x) => x.vehicle_type === v)!;
      assert.equal(o.available, true, v);
      assert.equal(o.unavailable_reason, null, v);
    }
  });

  it("a light parcel is no problem on a bicycle", () => {
    const { options } = quoteRoute(GRANDE_POSTE, [HYDRA], COURIER, 1, { weightKg: 1 });
    assert.equal(options.find((o) => o.vehicle_type === "bicycle")!.available, true);
  });

  it("recommends one available vehicle for the distance", () => {
    const km = routeKm(GRANDE_POSTE, [HYDRA]);
    assert.ok(haversineKm(GRANDE_POSTE, HYDRA) > 4 && km > 5 && km <= 15, `got ${km}`);
    const { options } = quoteRoute(GRANDE_POSTE, [HYDRA], COURIER);
    assert.deepEqual(options.filter((o) => o.recommended).map((o) => o.vehicle_type), ["motorcycle"]);
    // 4 kg: the bicycle is out, the moto stays the pick.
    const heavy = quoteRoute(GRANDE_POSTE, [HYDRA], COURIER, 1, { weightKg: 4 }).options;
    assert.deepEqual(heavy.filter((o) => o.recommended).map((o) => o.vehicle_type), ["motorcycle"]);
  });

  it("the weight is part of the quoted fare", () => {
    const km = routeKm(GRANDE_POSTE, [HYDRA]);
    const light = quoteRoute(GRANDE_POSTE, [HYDRA], COURIER).options.find((o) => o.vehicle_type === "motorcycle")!;
    const heavy = quoteRoute(GRANDE_POSTE, [HYDRA], COURIER, 1, { weightKg: 4 }).options.find((o) => o.vehicle_type === "motorcycle")!;
    assert.ok(km > 0);
    assert.equal(heavy.fare - light.fare, 40, "2 started kg above the 2 free ones × 20 DA");
  });
});

describe("simulate: ride payer total", () => {
  const prices: SimPrices = { ...PRICING_SEEDS };

  it("= fare + VAT on the fare + the 90 DA service fee", () => {
    const r = simulate("ride", { km: 5 }, prices);
    const fare = 100;
    assert.equal(r.payer_total, fare + vatOn(fare, 0.19) + 90);
    assert.equal(r.payer_total, 209);
    const by = Object.fromEntries(r.lines.map((l) => [l.label, l.amount]));
    assert.equal(by.service_fee, 90);
    assert.equal(by.vat, 19);
    // the breakdown still sums to the fare alone
    assert.equal(r.breakdown!.reduce((n, s) => n + s.amount, 0), fare);
  });

  it("night, weight and the female-rider fee feed the fare", () => {
    const night = simulate("ride", { km: 5, night: true }, prices);
    assert.equal(night.payer_total, 180 + vatOn(180, 0.19) + 90);
    const female = simulate("ride", { km: 5, female_rider_only: true }, prices);
    assert.equal(female.payer_total, 150 + vatOn(150, 0.19) + 90);
    const byClock = simulate("ride", { km: 5, at: at(22) }, prices);
    assert.equal(byClock.payer_total, night.payer_total, "23:00 Algiers is night");
  });

  it("a courier parcel over the vehicle's limit is too_heavy", () => {
    const r = simulate("courier", { km: 3, vehicle: "bicycle", weight_kg: 4 }, prices);
    assert.equal(r.unavailable, "too_heavy");
    assert.deepEqual(r.lines, []);
    assert.equal(simulate("courier", { km: 3, vehicle: "motorcycle", weight_kg: 4 }, prices).unavailable, null);
  });
});
