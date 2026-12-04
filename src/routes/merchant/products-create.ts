import { LIBRARY_COLUMNS, matchLibrary } from "../../lib/library-match";
import { withoutPriceAttribution } from "../../lib/price-history";
import { libraryAddPriceColumns, merchantWritableFields, newProductPriceError } from "../../lib/product-review";
import { supabaseAdmin } from "../../lib/supabase";
import { bearer, createRoute, errorResponses, IdParam, json, router } from "../../openapi";
import {
  CatalogError,
  createMerchantProductSchema,
  LibraryMatchConflict,
  MerchantProductResponse,
} from "../../validators/merchant";
import { ownedStore } from "./shared";

const app = router();

// ─── Merchant: add a product (from the Blink Library or manual) ──────
// Library products are approved at once with the library's content; the
// merchant only sets stock, how it's sold and store category. The price is
// never live on add: one sent with the product is a pending price suggestion
// (staff review), otherwise it comes later on the Pricing page — until then
// customers can't see it. Manual ones wait for staff review.
const route = createRoute({
  method: "post",
  path: "/stores/{id}/products",
  operationId: "createMerchantProduct",
  tags: ["merchant"],
  security: bearer,
  request: {
    params: IdParam,
    body: { ...json(createMerchantProductSchema), required: true },
  },
  responses: {
    201: json(MerchantProductResponse, "Created"),
    400: json(CatalogError, "Bad request (code price_invalid: the price must be > 0)"),
    401: errorResponses[401],
    403: errorResponses[403],
    404: errorResponses[404],
    409: json(
      LibraryMatchConflict,
      "The Blink Library already has this barcode (code library_match): add it from the library, or resubmit with confirm_manual"
    ),
  },
});

app.openapi(route, async (c) => {
  const user = c.get("user");
  const { id: storeId } = c.req.valid("param");
  const body = c.req.valid("json");
  if (!(await ownedStore(user.id, storeId))) return c.json({ error: "Store not found" }, 404);
  // A manual product needs a price > 0 (its Blink reference price); a library
  // one may come without (priced later), but a sent price must be > 0.
  const priceError = newProductPriceError(!!body.library_product_id, body.price);
  if (priceError) return c.json({ error: priceError, code: "price_invalid" as const }, 400);

  // A manual product whose barcode the library already has should be added from
  // the library (live at once, no review). confirm_manual overrides the guard.
  const barcode = (body.barcode ?? "").trim();
  if (!body.library_product_id && barcode && body.confirm_manual !== true) {
    // Fail open: a lookup error must never block a merchant from submitting.
    const hits = await matchLibrary({ barcode }, 5).catch(() => []);
    const [hit] = hits.filter((h) => h.match === "barcode");
    if (hit) {
      const { data: lib } = await supabaseAdmin
        .from("library_products")
        .select(LIBRARY_COLUMNS)
        .eq("id", hit.id)
        .maybeSingle();
      if (lib) {
        const { data: stocked } = await supabaseAdmin
          .from("store_products")
          .select("id")
          .eq("store_id", storeId)
          .eq("library_product_id", hit.id)
          .limit(1)
          .maybeSingle();
        return c.json(
          {
            error: "This product is already in the Blink Library — add it from the library instead.",
            code: "library_match" as const,
            library_product: lib as any,
            in_store: !!stocked,
          },
          409
        );
      }
    }
  }

  let base: Record<string, unknown> = {};
  if (body.library_product_id) {
    const { data: lib } = await supabaseAdmin
      .from("library_products")
      .select("*")
      .eq("id", body.library_product_id)
      .eq("status", "published")
      .maybeSingle();
    if (!lib) return c.json({ error: "Library product not found" }, 404);

    const { data: dup } = await supabaseAdmin
      .from("store_products")
      .select("id")
      .eq("store_id", storeId)
      .eq("library_product_id", lib.id)
      .maybeSingle();
    if (dup) return c.json({ error: "Product already in this store" }, 400);

    base = {
      title: lib.name_en || lib.name_fr || lib.name_ar,
      description: lib.description_en || null,
      barcode: lib.barcode,
      brand: lib.brand,
      category: lib.category,
      unit: lib.unit || null,
      photos: lib.photos ?? [],
      library_product_id: lib.id,
      sold_by: lib.sold_by ?? "unit",
      review_status: "approved",
    };
  } else {
    base = { review_status: "pending" };
  }

  // A library product keeps the library's title / photos / description /
  // brand / barcode / unit: it is approved because that content is Blink's.
  // confirm_manual is a request flag, not a column.
  const { library_product_id: _lib, price: _price, confirm_manual: _confirm, ...fields } = body;
  const row = { ...base, ...merchantWritableFields(!!body.library_product_id, fields) } as Record<string, any>;
  const photos: string[] = row.photos ?? [];
  // A library product is never priced live on add: a sent price is its first
  // suggestion and waits for staff. A manual product's price is its reference
  // (the whole product waits for review anyway).
  const priceColumns = body.library_product_id
    ? libraryAddPriceColumns(body.price)
    : { price: body.price ?? 0, blink_price: body.price ?? 0 };

  const { data, error } = await supabaseAdmin
    .from("store_products")
    .insert({
      ...row,
      store_id: storeId,
      image: photos[0] ?? "",
      ...priceColumns,
      price_update_source: "created" as const,
      price_updated_by: user.id,
    })
    .select()
    .single();

  if (error || !data) return c.json({ error: error?.message ?? "Could not add product" }, 400);

  if (body.library_product_id) {
    // Keep the library's "stores stocking this item" metric in step.
    const { count } = await supabaseAdmin
      .from("store_products")
      .select("id", { count: "exact", head: true })
      .eq("library_product_id", body.library_product_id);
    await supabaseAdmin
      .from("library_products")
      .update({ store_count: count ?? 0 })
      .eq("id", body.library_product_id);
  }

  return c.json({ product: withoutPriceAttribution(data) }, 201);
});

export default app;
