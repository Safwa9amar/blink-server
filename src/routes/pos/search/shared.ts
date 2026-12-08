import type { Context } from "hono";
import type { AuthEnv } from "../../../middleware/auth";
import { getPos } from "../../../middleware/pos-auth";
import type { SearchRole } from "../../../lib/pos-search";

/** The signed-in staff member (null = the owner) as the permission code needs them. */
export const staffOf = (c: Context<AuthEnv>) => getPos(c).staff;
export const roleOf = (c: Context<AuthEnv>): SearchRole => getPos(c).staff?.role ?? "owner";

// ─── Per-store candidate cache (typo-tolerant pass) ──────────────────
const TTL_MS = 60_000;
const MAX_ENTRIES = 400;
export const CANDIDATE_CAP = 3000;
const cache = new Map<string, { at: number; rows: unknown[] }>();

/** Rows cached per key for 60 s (shared by every till of the store). The loader is awaited once per miss. */
export async function cached<T>(key: string, load: () => Promise<T[]>, ttl = TTL_MS): Promise<T[]> {
  const now = Date.now();
  const hit = cache.get(key);
  if (hit && now - hit.at < ttl) return hit.rows as T[];
  const rows = await load();
  if (cache.size >= MAX_ENTRIES) {
    for (const [k, v] of cache) if (now - v.at >= ttl) cache.delete(k);
    while (cache.size >= MAX_ENTRIES) cache.delete(cache.keys().next().value as string);
  }
  cache.set(key, { at: now, rows });
  return rows;
}
export const clearSearchCache = () => cache.clear();
