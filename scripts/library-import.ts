// Fill the Blink Library with real Algerian supermarket products.
//
//   npm run library:import -- --sources topribejaia,openfoodfacts --max-pages 80
//   npm run library:import -- --from-json data/library/products-*.json --dry-run
//
// Flags:
//   --sources a,b       scraper sources to run (default: topribejaia,openfoodfacts)
//   --max-pages N       pages per source (default 40)
//   --from-json f...    import saved scrape files instead of scraping
//   --status s          auto | published | draft (default auto: published when the photo copied)
//   --limit N           add at most N new products (most popular first)
//   --fresh             also add the curated fresh list (fruit & veg, meat & fish, eggs)
//   --dry-run           classify + dedupe only, write nothing
//
// Undo an import: delete from library_products where source = '<source>';
import { readFile } from "fs/promises";
import { join } from "path";
import { freshCatalogProducts } from "../src/library/fresh-catalog";
import { importToLibrary, type ImportStatus } from "../src/library/import";
import { scrapeAll, type ScrapedProduct } from "../src/scrapers";

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

function args(name: string): string[] {
  const i = process.argv.indexOf(`--${name}`);
  if (i < 0) return [];
  const out: string[] = [];
  for (const v of process.argv.slice(i + 1)) {
    if (v.startsWith("--")) break;
    out.push(v);
  }
  return out;
}

async function main() {
  const dryRun = process.argv.includes("--dry-run");
  const status = (arg("status") ?? "auto") as ImportStatus;
  const limit = arg("limit") ? Number(arg("limit")) : undefined;

  let products: ScrapedProduct[] = [];
  const files = args("from-json");
  const freshOnly = process.argv.includes("--fresh") && !files.length && !arg("sources");
  if (process.argv.includes("--fresh")) {
    const fresh = await freshCatalogProducts();
    console.log(`Curated fresh list: ${fresh.length} items (${fresh.filter((p) => p.imageUrl).length} with photos)`);
    products.push(...fresh);
  }
  if (freshOnly) {
    // only the curated list
  } else if (files.length) {
    for (const f of files) {
      const data = JSON.parse(await readFile(f, "utf8"));
      products.push(...(Array.isArray(data) ? data : data.products ?? []));
    }
    console.log(`Loaded ${products.length} scraped products from ${files.length} file(s)`);
  } else {
    const sources = (arg("sources") ?? "topribejaia,openfoodfacts").split(",").map((s) => s.trim());
    const { results, outputPath } = await scrapeAll({
      sources,
      maxPages: Number(arg("max-pages") ?? 40),
      outputDir: join(process.cwd(), "data", "library"),
    });
    products = results.flatMap((r) => r.products);
    console.log(`Scraped ${products.length} products (saved to ${outputPath})`);
  }

  const stats = await importToLibrary(products, { status, dryRun, limit });
  console.log(JSON.stringify(stats, null, 2));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
