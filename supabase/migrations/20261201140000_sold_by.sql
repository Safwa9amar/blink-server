-- How a product is sold: by the piece ('unit') or by weight in kg ('weight').
-- Weight products (vegetables, fruit, meat...) are ordered in decimal kg
-- (1.5 kg); unit products only in whole pieces. Lives on the library product
-- (the default a merchant inherits) and on the store's own product.

alter table public.library_products
  add column if not exists sold_by text not null default 'unit';
alter table public.library_products
  drop constraint if exists library_products_sold_by_check;
alter table public.library_products
  add constraint library_products_sold_by_check check (sold_by in ('unit', 'weight'));

alter table public.store_products
  add column if not exists sold_by text not null default 'unit';
alter table public.store_products
  drop constraint if exists store_products_sold_by_check;
alter table public.store_products
  add constraint store_products_sold_by_check check (sold_by in ('unit', 'weight'));

-- Backfill: loose produce / meat (no barcode), fresh-market items priced per
-- kg, and anything sold "vrac" (in bulk). Eggs etc. ("30 pièces") stay 'unit'.
update public.library_products
set sold_by = 'weight'
where (category in ('Fruits & Vegetables', 'Meat & Fish') and barcode = '')
   or (source = 'blink-fresh' and unit ilike '%kg%')
   or name_fr ilike '%vrac%';

update public.store_products sp
set sold_by = lp.sold_by
from public.library_products lp
where sp.library_product_id = lp.id
  and sp.sold_by is distinct from lp.sold_by;
