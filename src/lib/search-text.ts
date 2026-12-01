// Fold a search query the same way `library_products.search_text` is folded
// (supabase/migrations/20261201120000_library_search_text.sql — keep the two
// character maps in sync): lowercase; Arabic hamza/alef forms → ا, ة → ه,
// ى → ي, tatweel and harakat removed; Latin accents → base letter.

const FROM = "أإآٱةىàâäáãéèêëíìîïóòôöõúùûüçñ";
const TO = "ااااهيaaaaaeeeeiiiiooooouuuucn";
const DROP = /[ـً-ْ]/g; // tatweel + harakat (ـ ً ٌ ٍ َ ُ ِ ّ ْ)

const MAP = new Map([...FROM].map((ch, i) => [ch, TO[i]]));

export function foldSearchText(s: string): string {
  return [...s.toLowerCase().replace(DROP, "")].map((ch) => MAP.get(ch) ?? ch).join("");
}

/**
 * A query ready for `.ilike("search_text", …)`: folded, PostgREST-unsafe
 * characters (`% , ( )`) blanked, spaces collapsed to `%` so words match in
 * any gap ("huile 5l" finds "Huile Elio 5 L"). Empty when nothing is left.
 */
export function searchPattern(q: string): string {
  const term = foldSearchText(q).replace(/[%,()*\\]/g, " ").trim().replace(/\s+/g, "%");
  return term ? `%${term}%` : "";
}
