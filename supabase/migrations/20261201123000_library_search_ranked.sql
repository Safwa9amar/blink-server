-- Ranked Blink Library search. A plain substring match puts "لحم" (meat)
-- inside "الحمراء" (red) and sorts by name; this ranks whole-word hits
-- first — a word may carry the Arabic prefixes و/ب/ل/ك/ف and/or the article
-- ال ("اللحم", "بلحم", "واللحم") — then everything else by similarity.
-- Every word of the query must appear (any order). Folding is fold_search()
-- / search_text (20261201120000, 20261201121000).

create or replace function public.search_library_products(
  p_q text,
  p_category text default null,
  p_limit int default 200
)
returns table (id uuid, rank int, score real)
language sql
stable
set search_path = public, extensions
as $$
  with q as (
    select
      public.fold_search(trim(coalesce(p_q, ''))) as term,
      -- each word, regex-escaped
      array(
        select regexp_replace(w, '([.^$*+?(){}\[\]\\|-])', '\\\1', 'g')
        from regexp_split_to_table(public.fold_search(trim(coalesce(p_q, ''))), '\s+') w
        where w <> ''
      ) as words
  )
  select lp.id,
    case
      when lp.search_text ~ ('(^|\s)([وبلكف]?(ال)?)' || q.words[1] || '(\s|$)') then 0  -- whole word
      when lp.search_text ~ ('(^|\s)([وبلكف]?(ال)?)' || q.words[1]) then 1               -- word prefix
      else 2                                                                            -- inside a word
    end as rank,
    similarity(lp.search_text, q.term)::real as score
  from public.library_products lp, q
  where cardinality(q.words) > 0
    and lp.status = 'published'
    and (p_category is null or p_category = '' or lp.category = p_category)
    and not exists (
      select 1 from unnest(q.words) w where lp.search_text !~ w
    )
  order by rank, score desc, lp.name_en
  limit greatest(1, least(coalesce(p_limit, 200), 500));
$$;

revoke all on function public.search_library_products(text, text, int) from public, anon, authenticated;
grant execute on function public.search_library_products(text, text, int) to service_role;
