// POST /pos/invoice-scans/{id}/save — create the products the merchant chose to add, then book the
// purchase in ONE SQL transaction (pos_save_invoice_scan). If that fails, the products created here go again.
import { mapPurchaseError, markupPrice } from "../../../lib/pos-purchases";
import { parseDuplicate } from "../../../lib/invoice-scan/save-errors";
import { rawKey } from "../../../lib/invoice-scan/reconcile";
import { libraryAddPriceColumns } from "../../../lib/product-review";
import { normalizeSearch } from "../../../lib/search-normalize";
import { supabaseAdmin } from "../../../lib/supabase";
import type { z } from "../../../openapi";
import type { posSaveScanBody } from "../../../validators/pos-invoice-scans";
import { createProduct } from "../catalog/product-ops";

export type SaveBody = z.infer<typeof posSaveScanBody>;
export type SaveFail = { status: 400 | 404 | 409; body: Record<string, unknown> };
export type SaveOk = { ok: true; result: Record<string, unknown> };

const round2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;

/** The store's product for a library item, adding it (like POST /pos/catalog/library/{id}/add) when absent. */
async function productForLibrary(
  storeId: string,
  userId: string | null,
  libraryId: string,
  price: number | null | undefined,
  cost: number
): Promise<{ id: string; created: boolean } | { error: string }> {
  const { data: lib } = await supabaseAdmin.from("library_products").select("*").eq("id", libraryId).eq("status", "published").maybeSingle();
  if (!lib) return { error: "A library product was not found." };
  const { data: have } = await supabaseAdmin
    .from("store_products")
    .select("id")
    .eq("store_id", storeId)
    .eq("library_product_id", libraryId)
    .maybeSingle();
  if (have) return { id: have.id, created: false };
  if (lib.barcode) {
    // The library's code already belongs to one of this store's products: that is the product.
    const { data: taken } = await supabaseAdmin
      .from("pos_barcodes")
      .select("product_id")
      .eq("store_id", storeId)
      .eq("code", String(lib.barcode).trim())
      .limit(1);
    if (taken?.[0]) return { id: taken[0].product_id, created: false };
  }
  const photos: string[] = lib.photos ?? [];
  const { data, error } = await supabaseAdmin
    .from("store_products")
    .insert({
      store_id: storeId,
      title: lib.name_en || lib.name_fr || lib.name_ar,
      description: lib.description_en || null,
      barcode: String(lib.barcode ?? "").trim(),
      brand: lib.brand,
      unit: lib.unit || null,
      photos,
      image: photos[0] ?? "",
      library_product_id: lib.id,
      sold_by: lib.sold_by,
      category: lib.category,
      stock: 0,
      review_status: "approved" as const,
      ...libraryAddPriceColumns(price ?? undefined),
      price_update_source: "created" as const,
      price_updated_by: userId,
      pos_price: price ?? null,
      cost_price: round2(cost),
      min_stock: 0,
      sale_unit: "each",
    })
    .select("id")
    .single();
  if (error || !data) return { error: error?.message ?? "Could not add a library product." };
  return { id: data.id, created: true };
}

async function refreshLibraryCounts(ids: string[]) {
  for (const id of ids) {
    const { count } = await supabaseAdmin.from("store_products").select("id", { count: "exact", head: true }).eq("library_product_id", id);
    await supabaseAdmin.from("library_products").update({ store_count: count ?? 0 }).eq("id", id);
  }
}

export async function saveScan(
  who: { storeId: string; staffId: string | null; actorId: string | null },
  scanId: string,
  body: SaveBody
): Promise<SaveOk | { fail: SaveFail }> {
  const bad = (error: string, code?: string): { fail: SaveFail } => ({ fail: { status: 400, body: { error, ...(code ? { code } : {}) } } });

  // Cheap guard before creating anything (the SQL function re-checks under a row lock).
  const { data: scan } = await supabaseAdmin.from("pos_invoice_scans").select("id,status").eq("id", scanId).eq("store_id", who.storeId).maybeSingle();
  if (!scan) return { fail: { status: 404, body: { error: "Invoice scan not found.", code: "scan_not_found" } } };
  if (scan.status !== "ready") return { fail: { status: 409, body: { error: "This invoice scan was already saved or discarded.", code: "scan_not_ready" } } };

  // Existing products must be this store's.
  const existingIds = [...new Set(body.lines.flatMap((l) => (l.product.type === "existing" ? [l.product.product_id] : [])))];
  if (existingIds.length) {
    const { data } = await supabaseAdmin.from("store_products").select("id").eq("store_id", who.storeId).in("id", existingIds);
    const ok = new Set((data ?? []).map((r: any) => r.id));
    const miss = existingIds.find((id) => !ok.has(id));
    if (miss) return bad("One or more products were not found in your store.", "product_not_found");
  }

  const created: string[] = [];
  const libraryCreated: string[] = [];
  const undo = async () => {
    if (created.length) await supabaseAdmin.from("store_products").delete().eq("store_id", who.storeId).in("id", created);
  };

  const byKey = new Map<string, string>();
  const productIds: string[] = [];
  for (const [i, l] of body.lines.entries()) {
    const p = l.product;
    if (p.type === "existing") {
      productIds.push(p.product_id);
      continue;
    }
    const key = p.type === "library" ? `lib:${p.library_id}` : `new:${normalizeSearch(p.title)}`;
    const seen = byKey.get(key);
    if (seen) {
      productIds.push(seen);
      continue;
    }
    if (p.type === "library") {
      const r = await productForLibrary(who.storeId, who.actorId, p.library_id, p.pos_price, l.cost_price);
      if ("error" in r) {
        await undo();
        return bad(`Line ${i + 1}: ${r.error}`, "library_not_found");
      }
      if (r.created) {
        created.push(r.id);
        libraryCreated.push(p.library_id);
      }
      byKey.set(key, r.id);
      productIds.push(r.id);
    } else {
      // A new product needs an online price > 0: the merchant's till price, else cost + the usual markup.
      const online = p.pos_price ?? markupPrice(l.cost_price);
      const r = await createProduct(
        { storeId: who.storeId, userId: who.actorId as string },
        {
          title: p.title,
          pos_price: p.pos_price ?? undefined,
          online_price: online,
          cost_price: round2(l.cost_price),
          stock: 0,
        }
      );
      if (!r.ok) {
        await undo();
        return bad(`Line ${i + 1}: ${r.error}`, r.code ?? "product_invalid");
      }
      created.push(r.id);
      byKey.set(key, r.id);
      productIds.push(r.id);
    }
  }

  const createdSet = new Set(created);
  const lines = body.lines.map((l, i) => ({
    product_id: productIds[i],
    quantity: l.quantity,
    cost_price: l.cost_price,
    // A brand-new product has no cost yet: it always takes the invoice's.
    update_cost: createdSet.has(productIds[i]) ? true : l.update_cost,
    raw_key: l.raw_name ? rawKey(l.raw_name) : "",
    pack_size: l.pack_size ?? 1,
  }));

  const { data, error } = await supabaseAdmin.rpc("pos_save_invoice_scan", {
    p_store_id: who.storeId,
    p_scan_id: scanId,
    p_staff_id: who.staffId,
    p_actor: who.actorId,
    p: {
      kind: body.kind,
      supplier_id: body.supplier_id ?? null,
      new_supplier: body.new_supplier ?? null,
      vendor_name: body.vendor_name ?? null,
      vendor_key: normalizeSearch(body.vendor_name),
      invoice_number: body.invoice_number ?? null,
      invoice_date: body.invoice_date ?? null,
      payment: body.kind === "supplier" ? (body.payment ?? { mode: "credit" }) : null,
      force_duplicate: body.force_duplicate ?? false,
      lines,
    },
  });
  if (error) {
    await undo();
    const dup = parseDuplicate(error.message);
    if (dup) {
      return {
        fail: {
          status: 409,
          body: { error: `Invoice ${dup.invoice_number} was already recorded on ${dup.date}.`, code: "duplicate_invoice", duplicate: dup },
        },
      };
    }
    const m = mapPurchaseError(error.message);
    if (m) return { fail: { status: m.status, body: { error: m.message, code: m.code } } };
    console.error("[invoice-scan] save:", error.message);
    return { fail: { status: 400, body: { error: "The purchase could not be saved." } } };
  }

  if (libraryCreated.length) await refreshLibraryCounts(libraryCreated).catch(() => undefined);
  return { ok: true, result: { ...(data as Record<string, unknown>), products_created: created.length } };
}
