// Smart search over the app's text (App preferences → Translations). Pure.
// Same folding and ranking as the POS search: accents, Arabic letter forms and
// case don't matter, words match in any order across the key and every language,
// best matches first. With no match, the closest words are tried (typos).
import { normalizeSearch } from "./search-normalize";
import { rankHit, trigramSimilarity } from "./pos-search";

export type TextDoc<T> = { item: T; key: string; texts: string[] };

/** How close a word must be to count as a typo of another. */
const CLOSE_WORD = 0.4;

/** "checkout.place_order" is also found as "place order". */
const keyWords = (key: string) => key.replace(/[._]/g, " ");

const wordsOf = (s: string) => normalizeSearch(s).split(/[\s.,;:!?()[\]{}"'«»،؛؟·/|_-]+/).filter(Boolean);

function byRank<T>(hits: { item: T; key: string; rank: number }[]): T[] {
  return hits.sort((a, b) => b.rank - a.rank || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)).map((h) => h.item);
}

/** Every doc in key order without a query; else ranked hits, or the closest ones (`fuzzy`). */
export function searchTexts<T>(docs: TextDoc<T>[], query: string | undefined): { items: T[]; fuzzy: boolean } {
  const q = normalizeSearch(query);
  if (!q) return { items: docs.map((d) => d.item), fuzzy: false };

  const exact = docs.flatMap((d) => {
    const rank = rankHit(q, [d.key, keyWords(d.key), ...d.texts]);
    if (!rank) return [];
    // Between equals, a text whose key has every word comes first.
    const key = normalizeSearch(keyWords(d.key));
    return [{ item: d.item, key: d.key, rank: rank + (wordsOf(q).every((w) => key.includes(w)) ? 0.5 : 0) }];
  });
  if (exact.length) return { items: byRank(exact), fuzzy: false };

  const queryWords = wordsOf(q).filter((w) => w.length >= 3);
  if (!queryWords.length) return { items: [], fuzzy: false };

  // Compare each query word with the distinct words once, not with every text.
  const docWords = docs.map((d) => new Set([keyWords(d.key), ...d.texts].flatMap(wordsOf)));
  const vocabulary = new Set<string>();
  for (const words of docWords) for (const w of words) vocabulary.add(w);
  const close = queryWords.map((qw) => {
    const scores = new Map<string, number>();
    for (const w of vocabulary) {
      if (Math.abs(w.length - qw.length) > 3) continue;
      const s = trigramSimilarity(qw, w);
      if (s >= CLOSE_WORD) scores.set(w, s);
    }
    return scores;
  });
  // Texts close to more of the words come first; a word close to nothing is ignored.
  const fuzzy = docs.flatMap((d, i) => {
    let rank = 0;
    for (const scores of close) {
      let best = 0;
      for (const [w, s] of scores) if (s > best && docWords[i].has(w)) best = s;
      if (best) rank += 1 + best;
    }
    return rank ? [{ item: d.item, key: d.key, rank }] : [];
  });
  return { items: byRank(fuzzy), fuzzy: fuzzy.length > 0 };
}
