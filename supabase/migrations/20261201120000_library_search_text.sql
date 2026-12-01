-- Blink Library: one normalized, searchable text per product.
--
-- Search used to OR five `ilike`s over the raw names, so Arabic spelling
-- variants never met: "ايليو" vs "إيليو" (hamza), "ة" vs "ه", "ى" vs "ي",
-- diacritics, tatweel, and French accents ("pates" vs "pâtes"). `search_text` folds all of them; the API folds the
-- query the same way (src/lib/search-text.ts — keep the two in sync).

alter table public.library_products
  add column if not exists search_text text generated always as (
    translate(
      lower(name_en || ' ' || name_fr || ' ' || name_ar || ' ' || brand || ' ' || barcode),
      -- hamza/alef forms → ا, ة → ه, ى → ي, Latin accents → base letter;
      -- the trailing chars (tatweel + harakat) have no counterpart → deleted
      'أإآٱةىàâäáãéèêëíìîïóòôöõúùûüçñـًٌٍَُِّْ',
      'ااااهيaaaaaeeeeiiiiooooouuuucn'
    )
  ) stored;

create index if not exists idx_library_products_search_trgm
  on public.library_products using gin (search_text extensions.gin_trgm_ops);
