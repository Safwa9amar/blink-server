-- match_library_products() compares folded text (same folding as
-- library_products.search_text / src/lib/search-text.ts), so an Arabic name
-- typed without hamza ("زيت ايليو") still matches "زيت إيليو". The name
-- prefilter now uses the indexed search_text column.

create or replace function public.fold_search(t text)
returns text
language sql
immutable
parallel safe
as $$
  select translate(
    lower(coalesce(t, '')),
    'أإآٱةىàâäáãéèêëíìîïóòôöõúùûüçñـًٌٍَُِّْ',
    'ااااهيaaaaaeeeeiiiiooooouuuucn'
  )
$$;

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
      nullif(public.fold_search(trim(coalesce(p_name, '') || ' ' || coalesce(p_brand, ''))), '') as term
  ),
  by_barcode as (
    select lp.id, 'barcode'::text as match, 1::real as score
    from public.library_products lp, q
    where q.barcode is not null and lp.status = 'published' and lp.barcode = q.barcode
  ),
  by_name as (
    select lp.id, 'name'::text as match,
      greatest(
        similarity(public.fold_search(lp.name_fr || ' ' || lp.brand), q.term),
        similarity(public.fold_search(lp.name_en || ' ' || lp.brand), q.term),
        similarity(public.fold_search(lp.name_ar || ' ' || lp.brand), q.term),
        similarity(public.fold_search(lp.name_fr), q.term),
        similarity(public.fold_search(lp.name_en), q.term),
        similarity(public.fold_search(lp.name_ar), q.term)
      )::real as score
    from public.library_products lp, q
    where q.term is not null and length(trim(q.term)) >= 3 and lp.status = 'published'
      and q.term <% lp.search_text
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
