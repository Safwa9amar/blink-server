-- Car rides (2/2): the `car` vehicle class (rides only) and its default fare.
-- Matching (src/lib/pricing/vehicle-classes.ts canTake): a car-based class goes
-- to car drivers only, and a car driver takes nothing else.

-- Classes may be based on a car.
alter table public.vehicle_classes drop constraint if exists vehicle_classes_base;
alter table public.vehicle_classes
  add constraint vehicle_classes_base check (base_vehicle in ('bicycle', 'motorcycle', 'car'));

insert into public.vehicle_classes (code, names, base_vehicle, services, exclusive, enabled, sort_order) values
  ('car', '{"en": "Car", "fr": "Voiture", "ar": "سيارة"}', 'car', array['ride'], false, true, 4)
on conflict (code) do nothing;

-- The car leg of the ride fare (= the code seed), so staff see and edit it.
-- A stored value that already has one is left alone.
update public.pricing_settings
   set value = value || '{"car": {"base": 300, "included_km": 3, "per_km": 50, "max_km": 60, "per_minute": 0}}'::jsonb
 where key = 'ride_fare'
   and not (value ? 'car');

-- The car speed of the fare formula (= the code seed, 30 km/h).
update public.pricing_settings
   set value = jsonb_set(value, '{speed_kmh,car}', '30'::jsonb)
 where key = 'fare_formula'
   and jsonb_typeof(value -> 'speed_kmh') = 'object'
   and not ((value -> 'speed_kmh') ? 'car');
