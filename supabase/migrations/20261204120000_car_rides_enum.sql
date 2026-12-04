-- Car rides (1/2): riders can drive a car. Its own file because a new enum
-- value can't be used in the transaction that adds it.
alter type public.vehicle_type add value if not exists 'car';
