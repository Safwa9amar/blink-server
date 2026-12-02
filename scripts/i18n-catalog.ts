// Send the app's built-in text to the dashboard (App preferences → Translations).
// Run after each app release / OTA, from the released ~/blink checkout:
//
//   npm run i18n:catalog -- --dry-run
//   npm run i18n:catalog
//
// Flags:
//   --dry-run        print the difference, write nothing
//   --force          allow marking more than 10% of the keys as removed
//   --locales <dir>  default ../blink/i18n/locales
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { APP_TEXT_LANGS, buildCatalog, diffCatalog, flattenLocale, type AppTextLang, type CatalogRow } from "../src/lib/app-text";
import { supabaseAdmin } from "../src/lib/supabase";

const flag = (name: string) => process.argv.includes(`--${name}`);
const at = process.argv.indexOf("--locales");
const dir = resolve(at >= 0 ? process.argv[at + 1] : "../blink/i18n/locales");

async function readCurrent(): Promise<Map<string, CatalogRow>> {
  const rows = new Map<string, CatalogRow>();
  for (let from = 0; ; from += 1000) {
    const { data, error } = await supabaseAdmin
      .from("app_text_catalog")
      .select("key, en, ar, fr, ch, removed_at")
      .order("key")
      .range(from, from + 999);
    if (error) throw new Error(error.message);
    for (const r of data ?? []) rows.set(r.key as string, r as CatalogRow);
    if ((data ?? []).length < 1000) return rows;
  }
}

async function main() {
  const locales = Object.fromEntries(
    APP_TEXT_LANGS.map((l) => [l, flattenLocale(JSON.parse(readFileSync(resolve(dir, `${l}.json`), "utf8")))])
  ) as Record<AppTextLang, Record<string, string>>;
  const next = buildCatalog(locales);
  const diff = diffCatalog(next, await readCurrent());
  console.log(`${dir}: ${next.size} keys`);
  for (const kind of ["added", "changed", "returned", "removed"] as const) {
    console.log(`${kind}: ${diff[kind].length}${diff[kind].length ? `  e.g. ${diff[kind].slice(0, 5).join(", ")}` : ""}`);
  }
  if (flag("dry-run")) return;
  if (diff.tooManyRemoved && !flag("force")) {
    throw new Error("More than 10% of the keys would be removed. Check the checkout, or pass --force.");
  }

  const syncedAt = new Date().toISOString();
  const write = [...diff.added, ...diff.changed, ...diff.returned].map((k) => ({ ...next.get(k)!, synced_at: syncedAt }));
  for (let i = 0; i < write.length; i += 500) {
    const { error } = await supabaseAdmin.from("app_text_catalog").upsert(write.slice(i, i + 500), { onConflict: "key" });
    if (error) throw new Error(error.message);
  }
  for (let i = 0; i < diff.removed.length; i += 100) {
    const { error } = await supabaseAdmin
      .from("app_text_catalog")
      .update({ removed_at: syncedAt, synced_at: syncedAt })
      .in("key", diff.removed.slice(i, i + 100));
    if (error) throw new Error(error.message);
  }
  console.log(`Saved ${write.length} and marked ${diff.removed.length} as removed.`);
}

main().then(
  () => process.exit(0),
  (err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  }
);
