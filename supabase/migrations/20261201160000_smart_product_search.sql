-- Smarter, paginated product search.
--
-- 1. search_library(): one ranked search over the Blink Library with
--    filters (status, category, sold_by, source), paging and a total count.
--    Ranking: whole word (Arabic prefixes و/ب/ل/ك/ف + ال understood) >
--    word prefix > inside a word > typo-tolerant match (trigram word
--    similarity, for queries where not every word matched literally).
--    Without a query it browses: most-stocked first, then by name.
--    Replaces search_library_products() for new code (that one stays for
--    the previous server build).
-- 2. store_products.search_text: folded title + brand + barcode + the
--    library item's en/fr/ar names (store products copy one title only, so
--    an Arabic search could never find them). Kept current by triggers on
--    both tables; customer store search matches it word by word.

-- ─── 1. Library ──────────────────────────────────────────────────────

create or replace function public.search_library(
  p_q text default '',
  p_category text default null,
  p_status text default 'published',
  p_sold_by text default null,
  p_source text default null,
  p_limit int default 40,
  p_offset int default 0
)
returns table (id uuid, rank int, score real, total bigint)
language sql
stable
set search_path = public, extensions
as $$
  with q as (
    select
      public.fold_search(trim(coalesce(p_q, ''))) as term,
      array(
        select regexp_replace(w, '([.^$*+?(){}\[\]\\|-])', '\\\1', 'g')
        from regexp_split_to_table(public.fold_search(trim(coalesce(p_q, ''))), '\s+') w
        where w <> ''
      ) as words
  ),
  base as (
    select lp.id, lp.search_text, lp.name_en, lp.store_count
    from public.library_products lp
    where (coalesce(p_status, '') = '' or lp.status::text = p_status)
      and (coalesce(p_category, '') = '' or lp.category = p_category)
      and (coalesce(p_sold_by, '') = '' or lp.sold_by = p_sold_by)
      and (coalesce(p_source, '') = '' or lp.source = p_source)
  ),
  hits as (
    -- browse (no query)
    select b.id, 0 as rank, 0::real as score, b.store_count, b.name_en
    from base b, q
    where cardinality(q.words) = 0
    union all
    -- every word present
    select b.id,
      case
        when b.search_text ~ ('(^|\s)([وبلكف]?(ال)?)' || q.words[1] || '(\s|$)') then 0
        when b.search_text ~ ('(^|\s)([وبلكف]?(ال)?)' || q.words[1]) then 1
        else 2
      end,
      similarity(b.search_text, q.term)::real, b.store_count, b.name_en
    from base b, q
    where cardinality(q.words) > 0
      and not exists (select 1 from unnest(q.words) w where b.search_text !~ w)
    union all
    -- typo tolerance ("tomatte", "حلب"): a close trigram match instead
    select b.id, 3, word_similarity(q.term, b.search_text)::real, b.store_count, b.name_en
    from base b, q
    where cardinality(q.words) > 0
      and length(q.term) >= 3
      and q.term <% b.search_text
      and exists (select 1 from unnest(q.words) w where b.search_text !~ w)
  )
  select h.id, h.rank, h.score, count(*) over () as total
  from hits h
  order by h.rank, h.score desc, h.store_count desc, h.name_en
  limit greatest(1, least(coalesce(p_limit, 40), 500))
  offset greatest(0, coalesce(p_offset, 0));
$$;

revoke all on function public.search_library(text, text, text, text, text, int, int) from public, anon, authenticated;
grant execute on function public.search_library(text, text, text, text, text, int, int) to service_role;

-- ─── 2. Store products ───────────────────────────────────────────────

alter table public.store_products
  add column if not exists search_text text not null default '';

create or replace function public.store_products_set_search_text()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  new.search_text := public.fold_search(
    coalesce(new.title, '') || ' ' || coalesce(new.brand, '') || ' ' || coalesce(new.barcode, '') || ' ' ||
    coalesce(
      (select lp.name_en || ' ' || lp.name_fr || ' ' || lp.name_ar
       from public.library_products lp
       where lp.id = new.library_product_id),
      ''
    )
  );
  return new;
end;
$$;

drop trigger if exists trg_store_products_search_text on public.store_products;
create trigger trg_store_products_search_text
  before insert or update of title, brand, barcode, library_product_id
  on public.store_products
  for each row execute function public.store_products_set_search_text();

-- A library rename re-folds the store products that carry it (a column
-- listed in SET fires the column trigger above even when unchanged).
create or replace function public.library_products_sync_store_search()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if new.name_en is distinct from old.name_en
     or new.name_fr is distinct from old.name_fr
     or new.name_ar is distinct from old.name_ar then
    update public.store_products
    set library_product_id = library_product_id
    where library_product_id = new.id;
  end if;
  return null;
end;
$$;

drop trigger if exists trg_library_products_sync_store_search on public.library_products;
create trigger trg_library_products_sync_store_search
  after update of name_en, name_fr, name_ar on public.library_products
  for each row execute function public.library_products_sync_store_search();

-- Backfill (fires the BEFORE trigger: library_product_id is in SET).
update public.store_products set library_product_id = library_product_id;

create index if not exists idx_store_products_search_trgm
  on public.store_products using gin (search_text extensions.gin_trgm_ops);
