-- Price sheet (2026-12): per-km ride / courier fares with a night premium,
-- parcel weight pricing, cars on courier, a 90 DA service fee on every
-- service, 19% VAT on ride / courier fares, a female-rider fee and a
-- high-traffic surcharge for cars. Every value stays editable in the staff
-- console (Pricing). Idempotent. Apply BEFORE the server that reads
-- orders.vat_amount.

-- VAT on a courier / ride fare: the amount and the rate it was computed at.
-- total = delivery_fee - discount + vat_amount + service_fee.
alter table public.orders add column if not exists vat_amount numeric(10, 2) not null default 0;
alter table public.orders add column if not exists vat_rate numeric(6, 4);

-- Cars also carry parcels.
update public.vehicle_classes
   set services = array_append(services, 'courier')
 where code = 'car'
   and not ('courier' = any (services));

-- New defaults. The fare keys only replace the legs the sheet prices: any
-- other class staff added (and extra_stop_fee) keep their stored value.
update public.pricing_settings
   set value = '{"amount": 90}'::jsonb
 where key = 'service_fee';

update public.pricing_settings
   set value = value || '{
     "motorcycle": {"base": 0, "included_km": 0, "per_km": 20, "max_km": 40, "per_minute": 0, "night_per_km": 15, "free_kg": 0, "per_kg": 0, "max_kg": 0},
     "car":        {"base": 0, "included_km": 0, "per_km": 30, "max_km": 60, "per_minute": 0, "night_per_km": 20, "free_kg": 0, "per_kg": 0, "max_kg": 0}
   }'::jsonb
 where key = 'ride_fare';

update public.pricing_settings
   set value = value || '{
     "bicycle":    {"base": 0, "included_km": 0, "per_km": 15, "max_km": 10, "per_minute": 0, "night_per_km": 0,  "free_kg": 1, "per_kg": 15, "max_kg": 3},
     "motorcycle": {"base": 0, "included_km": 0, "per_km": 20, "max_km": 40, "per_minute": 0, "night_per_km": 15, "free_kg": 2, "per_kg": 20, "max_kg": 5},
     "car":        {"base": 0, "included_km": 0, "per_km": 30, "max_km": 60, "per_minute": 0, "night_per_km": 20, "free_kg": 5, "per_kg": 25, "max_kg": 0}
   }'::jsonb
 where key = 'courier_fare';

insert into public.pricing_settings (key, value) values
  ('fare_extras', '{"night_start_hour": 22, "night_end_hour": 6, "female_rider_fee": 50, "vat_rate": 0.19, "recommend_bicycle_max_km": 5, "recommend_motorcycle_max_km": 15}'),
  ('traffic_surcharge', '{"active": false, "amount": 10, "every_km": 3}')
on conflict (key) do nothing;
