-- Blink Library: provenance + duplicate detection.
--
-- 1. `source` / `source_ref` record where a library product came from:
--    'manual' (typed in the dashboard), a scraper source ('topribejaia',
--    'openfoodfacts', ...) with the page URL / barcode as ref, or 'merchant'
--    (staff promoted a reviewed merchant product) with the store_products id.
--    Scraped rows stay removable as a batch: delete ... where source = '<x>'.
-- 2. A barcode is unique across the library (empty barcodes excepted), so an
--    import or a promote can never create the same EAN twice.
-- 3. match_library_products(): the merchant "is this already in the Blink
--    Library?" check — exact barcode first, then trigram name similarity.

alter table public.library_products
  add column if not exists source text not null default 'manual',
  add column if not exists source_ref text not null default '';

create index if not exists idx_library_products_source on public.library_products (source);

create unique index if not exists uq_library_products_barcode
  on public.library_products (barcode)
  where barcode <> '';

create extension if not exists pg_trgm with schema extensions;

create index if not exists idx_library_products_name_trgm
  on public.library_products
  using gin ((lower(name_fr || ' ' || name_en || ' ' || name_ar || ' ' || brand)) extensions.gin_trgm_ops);

-- Published library products that look like the merchant's product.
-- match = 'barcode' (score 1) or 'name' (trigram similarity >= p_min_score).
create or replace function public.match_library_products(
  p_barcode text default '',
  p_name text default '',
  p_brand text default '',
  p_limit int default 5,
  p_min_score real default 0.35
)
returns table (id uuid, match text, score real)
language sql
stable
set search_path = public, extensions
as $$
  with q as (
    select
      nullif(trim(coalesce(p_barcode, '')), '') as barcode,
      nullif(lower(trim(coalesce(p_name, '') || ' ' || coalesce(p_brand, ''))), '') as term
  ),
  by_barcode as (
    select lp.id, 'barcode'::text as match, 1::real as score
    from public.library_products lp, q
    where q.barcode is not null and lp.status = 'published' and lp.barcode = q.barcode
  ),
  by_name as (
    select lp.id, 'name'::text as match,
      greatest(
        similarity(lower(lp.name_fr || ' ' || lp.brand), q.term),
        similarity(lower(lp.name_en || ' ' || lp.brand), q.term),
        similarity(lower(lp.name_ar || ' ' || lp.brand), q.term),
        similarity(lower(lp.name_fr), q.term),
        similarity(lower(lp.name_en), q.term)
      )::real as score
    from public.library_products lp, q
    where q.term is not null and length(q.term) >= 3 and lp.status = 'published'
      -- word-similarity prefilter (GIN-indexed); ranked by full similarity below
      and q.term <% lower(lp.name_fr || ' ' || lp.name_en || ' ' || lp.name_ar || ' ' || lp.brand)
  )
  select id, match, score from (
    select * from by_barcode
    union all
    select * from by_name where score >= p_min_score and id not in (select id from by_barcode)
  ) m
  order by score desc
  limit greatest(1, least(p_limit, 20));
$$;

revoke all on function public.match_library_products(text, text, text, int, real) from public, anon, authenticated;
grant execute on function public.match_library_products(text, text, text, int, real) to service_role;
