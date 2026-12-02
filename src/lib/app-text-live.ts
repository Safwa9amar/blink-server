// The live release, cached 15 s like lib/pricing: a load error serves the last
// good copy (none on a cold start) and retries after ~2 s.
import { entriesByLang, type AppTextEntry, type AppTextLang } from "./app-text";
import { supabaseAdmin } from "./supabase";

export type LiveText = { version: number; entries: Record<AppTextLang, Record<string, string>> };

const TTL_MS = 15_000;
const ERROR_TTL_MS = 2_000;

let cache: { value: LiveText | null; expires: number } | null = null;
let inflight: Promise<LiveText | null> | null = null;
let lastGood: LiveText | null = null;
let generation = 0;

/** The newest release row, uncached (staff screens and publish checks). */
export async function readLiveRelease(): Promise<{ version: number; entries: AppTextEntry[] }> {
  const { data, error } = await supabaseAdmin
    .from("app_text_releases")
    .select("version, entries")
    .order("version", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error) throw new Error(`[app-text] live release read failed: ${error.message}`);
  return data ? { version: data.version as number, entries: data.entries as AppTextEntry[] } : { version: 0, entries: [] };
}

/** null = unknown (the database failed before anything was ever loaded). */
export async function liveText(): Promise<LiveText | null> {
  if (cache && Date.now() < cache.expires) return cache.value;
  if (inflight) return inflight;
  const gen = generation;
  const p: Promise<LiveText | null> = readLiveRelease()
    .then((r) => {
      const value: LiveText = { version: r.version, entries: entriesByLang(r.entries) };
      if (gen === generation) {
        lastGood = value;
        cache = { value, expires: Date.now() + TTL_MS };
      }
      return value;
    })
    .catch((err) => {
      console.error("[app-text] load failed", err instanceof Error ? err.message : err);
      if (gen === generation) cache = { value: lastGood, expires: Date.now() + ERROR_TTL_MS };
      return lastGood;
    })
    .finally(() => {
      if (inflight === p) inflight = null;
    });
  inflight = p;
  return p;
}

/** Staff publishes call this so this instance serves the new release at once. */
export function invalidateLiveText() {
  generation++;
  cache = null;
  inflight = null;
}

/** The public answer for an app holding `known`. With no readable release the app keeps what it has. */
export function translationsAnswer(live: LiveText | null, known: number) {
  if (!live) return { version: known, changed: false as const };
  if (live.version === known) return { version: live.version, changed: false as const };
  return { version: live.version, changed: true as const, entries: live.entries };
}
