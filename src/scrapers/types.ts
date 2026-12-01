export interface ScrapedProduct {
  source: string;
  sourceUrl: string;
  name: string;
  nameAr?: string;
  nameFr?: string;
  nameEn?: string;
  price: number | null;
  originalPrice?: number | null;
  currency: string;
  category: string;
  subcategory?: string;
  description?: string;
  imageUrl?: string;
  images?: string[];
  brand?: string;
  seller?: string;
  availability?: string;
  location?: string;
  barcode?: string;
  ean?: string;
  sku?: string;
  tags?: string[];
  /** Source-specific popularity (e.g. Open Food Facts scans) — higher first. */
  popularity?: number;
  /**
   * Curated items only: skip the item when its library category already has a
   * product whose name contains any of these words (folded, any language).
   */
  existsIf?: string[];
  /** Pack size as printed, e.g. "1 kg", "1,5 L". */
  quantity?: string;
  scrapedAt: string;
}

export interface ScraperResult {
  source: string;
  url: string;
  products: ScrapedProduct[];
  totalFound: number;
  errors: string[];
  duration: number;
}

export interface ScraperConfig {
  name: string;
  enabled: boolean;
  baseUrl: string;
  rateLimit: number; // ms between requests
  maxPages: number;
}
