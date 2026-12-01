import type { ScraperResult, ScrapedProduct } from "./types.js";
import { fetchJson, makeProduct, sleep } from "./utils.js";

const GRAPHQL_URL = "https://api.ouedkniss.com/graphql";

const SEARCH_QUERY = `
  query SearchQuery($q: String, $categorySlug: String, $count: Int, $page: Int) {
    search(q: $q, filter: { categorySlug: $categorySlug, count: $count, page: $page }) {
      announcements {
        data {
          id
          title
          slug
          description
          price
          priceType
          priceUnit
          oldPrice
          category {
            name
            slug
          }
          defaultMedia {
            mediaUrl
          }
          cities {
            name
          }
          store {
            name
          }
          hasDelivery
          isFromStore
          createdAt
        }
        paginatorInfo {
          lastPage
          total
        }
      }
    }
  }
`;

// Ouedkniss is Algeria's main marketplace; only the categories the Blink
// Library carries from it (phone accessories, plumbing supplies), and only
// listings from registered stores with a photo (new goods, not private ads).
// The old broad list (vehicles, real estate, clothing…) fed nothing but junk.
const CATEGORIES = [
  "telephones-chargeurs_cables",
  "telephones-ecouteurs_son",
  "telephones-accessoires",
  "materiaux_equipement-plomberie",
];

async function fetchWithRetry(options: RequestInit): Promise<any | null> {
  for (let attempt = 0; attempt < 4; attempt++) {
    const data = await fetchJson(GRAPHQL_URL, options);
    if (data?.data?.search) return data;
    await sleep(8_000 * (attempt + 1));
  }
  return null;
}

export async function scrapeOuedkniss(
  maxPages = 5
): Promise<ScraperResult> {
  const start = Date.now();
  const products: ScrapedProduct[] = [];
  const errors: string[] = [];

  for (const category of CATEGORIES) {
    for (let page = 1; page <= maxPages; page++) {
      try {
        // The API rate-limits bursts (null response): back off and retry
        // instead of mistaking it for the last page.
        const data = await fetchWithRetry({
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: "https://www.ouedkniss.com",
            Referer: "https://www.ouedkniss.com/",
          },
          body: JSON.stringify({
            query: SEARCH_QUERY,
            variables: {
              categorySlug: category,
              count: 40,
              page,
            },
          }),
        });

        const announcements =
          data?.data?.search?.announcements?.data;
        if (!announcements?.length) break;

        for (const item of announcements) {
          if (!item.isFromStore || !item.defaultMedia?.mediaUrl) continue;
          products.push(
            makeProduct({
              source: "ouedkniss",
              sourceUrl: `https://www.ouedkniss.com/${item.slug}-d${item.id}`,
              name: item.title,
              price: item.price ?? null,
              originalPrice: item.oldPrice ?? null,
              currency: "DZD",
              category: item.category?.name ?? category,
              tags: [item.category?.name, category.replace(/[-_]/g, " ")].filter(Boolean),
              description: item.description ?? undefined,
              imageUrl: item.defaultMedia?.mediaUrl ?? undefined,
              seller: item.store?.name ?? undefined,
              location: item.cities?.[0]?.name ?? undefined,
              availability: item.hasDelivery ? "delivery" : "pickup",
            })
          );
        }

        const lastPage =
          data?.data?.search?.announcements?.paginatorInfo?.lastPage ?? 1;
        if (page >= lastPage) break;

        await sleep(1500);
      } catch (err: any) {
        errors.push(`ouedkniss/${category}/p${page}: ${err.message}`);
      }
    }
    await sleep(2000);
  }

  return {
    source: "ouedkniss",
    url: "https://www.ouedkniss.com",
    products,
    totalFound: products.length,
    errors,
    duration: Date.now() - start,
  };
}
