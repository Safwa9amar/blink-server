// Create / update of a till product — shared by the product routes, the CSV
// import and the library "add to my store". Online price + review state follow
// the merchant rules (lib/product-review.ts); the POS-only columns are written
// directly.
import { priceAttribution } from "../../../lib/price-history";
import { normalizeBarcodes } from "../../../lib/pos-catalog";
import { parsePosDbError } from "../../../lib/pos-sales";
import {
  merchantWritableFields,
  newProductPriceError,
  resolveProductUpdate,
  sameInstant,
  type ProductEdit,
  type ProductReviewState,
} from "../../../lib/product-review";
import { supabaseAdmin } from "../../../lib/supabase";
import { loadProduct } from "./shared";

export interface OpCtx {
  storeId: string;
  userId: string;
}

export type OpFail = {
  ok: false;
  status: 400 | 404 | 409;
  error: string;
  code?: string;
  field?: string;
};
export type OpOk = { ok: true; id: string };

const round2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;
const round3 = (n: number) => Math.round((n + Number.EPSILON) * 1000) / 1000;

/** A code already used by ANOTHER product of the store, or null. */
async function takenBarcode(storeId: string, codes: string[], exceptProductId?: string): Promise<string | null> {
  if (!codes.length) return null;
  let q = supabaseAdmin.from("pos_barcodes").select("code, product_id").eq("store_id", storeId).in("code", codes);
  if (exceptProductId) q = q.neq("product_id", exceptProductId);
  const { data } = await q.limit(1);
  return data?.[0]?.code ?? null;
}

const photosFor = (image: string | undefined, current: string[]) => {
  if (image === undefined) return undefined;
  if (image === "") return [];
  return image === current[0] ? undefined : [image, ...current.slice(1)];
};

export interface ProductInput {
  /** Offline tills choose the id of a new product (a client UUID). The online routes never set it. */
  id?: string;
  title?: string;
  description?: string | null;
  image?: string;
  brand?: string;
  category?: string;
  barcodes?: string[];
  pos_price?: number;
  cost_price?: number | null;
  stock?: number;
  min_stock?: number;
  sale_unit?: string;
  production_date?: string | null;
  expiry_date?: string | null;
  is_available?: boolean;
  online_price?: number;
}

export async function createProduct(ctx: OpCtx, body: ProductInput): Promise<OpOk | OpFail> {
  // Same rule as a manual merchant product: its online price becomes Blink's reference.
  const online = body.online_price ?? body.pos_price;
  const priceError = newProductPriceError(false, online);
  if (priceError) return { ok: false, status: 400, error: priceError, code: "price_invalid", field: "price" };

  const codes = normalizeBarcodes(body.barcodes);
  const taken = await takenBarcode(ctx.storeId, codes);
  if (taken) return { ok: false, status: 400, error: `Barcode(s) already exist: ${taken}`, code: "barcode_taken", field: "barcodes" };

  const photos = body.image ? [body.image] : [];
  const { data, error } = await supabaseAdmin
    .from("store_products")
    .insert({
      ...(body.id ? { id: body.id } : {}),
      store_id: ctx.storeId,
      title: body.title!,
      description: body.description ?? null,
      image: photos[0] ?? "",
      photos,
      brand: body.brand ?? "",
      category: body.category ?? "",
      barcode: codes[0] ?? "",
      price: round2(online!),
      blink_price: round2(online!),
      price_update_source: "created" as const,
      price_updated_by: ctx.userId,
      review_status: "pending" as const,
      pos_price: body.pos_price === undefined ? null : round2(body.pos_price),
      cost_price: body.cost_price == null ? null : round2(body.cost_price),
      stock: round3(body.stock ?? 0),
      min_stock: round3(body.min_stock ?? 0),
      sale_unit: body.sale_unit ?? "each",
      production_date: body.production_date ?? null,
      expiry_date: body.expiry_date ?? null,
      is_available: body.is_available ?? true,
    })
    .select("id")
    .single();
  if (error || !data) return { ok: false, status: 400, error: error?.message ?? "Failed to add product" };

  if (codes.length) {
    const { error: bErr } = await supabaseAdmin.rpc("pos_replace_barcodes", {
      p_store_id: ctx.storeId,
      p_product_id: data.id,
      p_codes: codes,
    });
    if (bErr) {
      await supabaseAdmin.from("store_products").delete().eq("id", data.id);
      const e = parsePosDbError(bErr.message);
      return { ok: false, status: 400, error: e?.message ?? bErr.message, code: e?.code, field: "barcodes" };
    }
  }
  return { ok: true, id: data.id };
}

/** `existing` must be a row of ctx.storeId (loadProduct). */
export async function updateProduct(
  ctx: OpCtx,
  existing: NonNullable<Awaited<ReturnType<typeof loadProduct>>>,
  body: ProductInput & { expected_updated_at?: string }
): Promise<OpOk | OpFail> {
  if (body.expected_updated_at && !sameInstant(body.expected_updated_at, existing.updated_at)) {
    return { ok: false, status: 409, error: "This product changed while you were editing it. Reload and try again.", code: "stale" };
  }
  const library = !!existing.library_product_id;
  const currentPhotos = existing.photos ?? [];

  let codes: string[] | undefined;
  if (body.barcodes !== undefined) {
    codes = normalizeBarcodes(body.barcodes);
    // A library product's primary code is the library's; extra scan codes stay the merchant's.
    if (library) codes = normalizeBarcodes([existing.barcode ?? "", ...codes]);
    const taken = await takenBarcode(ctx.storeId, codes, existing.id);
    if (taken) {
      return { ok: false, status: 400, error: `Barcode ${taken} is already in use by another product.`, code: "barcode_taken", field: "barcodes" };
    }
  }

  const photos = photosFor(body.image, currentPhotos);
  // Content (identity) + the merchant-owned columns: library products only take category/availability.
  const content = merchantWritableFields(library, {
    title: body.title,
    description: body.description,
    brand: body.brand,
    category: body.category,
    photos,
    barcode: codes ? (codes[0] ?? "") : undefined,
    is_available: body.is_available, // stock is deliberately absent: it only changes via pos_stock_change
  });

  // The online price is only ever a suggestion (±20% of Blink's reference, else review).
  const review = resolveProductUpdate(existing as unknown as ProductReviewState, {
    ...(content as ProductEdit),
    price: body.online_price,
  });
  if (!review.ok) return { ok: false, status: 400, error: review.error, code: review.code, field: "price" };

  // POS-only columns: always the merchant's, no review.
  const posOnly: Record<string, unknown> = {};
  if (body.pos_price !== undefined) posOnly.pos_price = round2(body.pos_price);
  if (body.cost_price !== undefined) posOnly.cost_price = body.cost_price === null ? null : round2(body.cost_price);
  if (body.min_stock !== undefined) posOnly.min_stock = round3(body.min_stock);
  if (body.sale_unit !== undefined) posOnly.sale_unit = body.sale_unit;
  if (body.production_date !== undefined) posOnly.production_date = body.production_date;
  if (body.expiry_date !== undefined) posOnly.expiry_date = body.expiry_date;

  const patch: Record<string, unknown> = { ...content, ...posOnly, ...review.columns };
  Object.assign(patch, priceAttribution(patch, "merchant", ctx.userId));
  if (photos) patch.image = photos[0] ?? "";

  if (Object.keys(patch).length) {
    // Optimistic concurrency: only write over the row the rules were applied to.
    const { data, error } = await supabaseAdmin
      .from("store_products")
      .update(patch)
      .eq("id", existing.id)
      .eq("store_id", ctx.storeId)
      .eq("updated_at", existing.updated_at)
      .select("id")
      .maybeSingle();
    if (error) return { ok: false, status: 400, error: error.message };
    if (!data) {
      return { ok: false, status: 409, error: "This product changed while you were editing it. Reload and try again.", code: "stale" };
    }
  }

  if (codes) {
    const { error: bErr } = await supabaseAdmin.rpc("pos_replace_barcodes", {
      p_store_id: ctx.storeId,
      p_product_id: existing.id,
      p_codes: codes,
    });
    if (bErr) {
      const e = parsePosDbError(bErr.message);
      return { ok: false, status: 400, error: e?.message ?? bErr.message, code: e?.code, field: "barcodes" };
    }
  }
  return { ok: true, id: existing.id };
}
