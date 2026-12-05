// Create a scan: store the pages, OCR -> LLM -> reconcile -> match, persist the row.
// Sync (~5-15 s). A failed read keeps the row with status `failed` so the user can see it.
import { randomUUID } from "node:crypto";
import { env } from "../../config/env";
import { parseImageDataUrl, type ParsedImage } from "../pos-repairs";
import { supabaseAdmin } from "../supabase";
import { assertAiAvailable, extractInvoice } from "./extract";
import { imageSize } from "./image-size";
import { matchLines, loadSuppliers, matchSupplier } from "./match";
import { runOcr } from "./ocr";
import { applyPack, reconcile } from "./reconcile";
import { ScanError, type InvoiceScan, type OcrWord, type ScanSource } from "./types";

export const BUCKET = "pos-invoices";
export const SCAN_TTL_DAYS = 7;
export const MAX_PAGES = 5;
const EXT: Record<string, string> = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp" };

export interface Principal {
  storeId: string;
  staffId: string | null;
  actorId: string | null;
}

/** Validate the page data URLs (1..5, supported image types, <= 3 MB each). */
export function parsePages(pages: string[]): ParsedImage[] {
  if (!pages.length || pages.length > MAX_PAGES) throw new ScanError(`Send 1 to ${MAX_PAGES} pages.`, 400, "invalid_pages");
  return pages.map((p, i) => {
    const img = parseImageDataUrl(p);
    if (!img) throw new ScanError(`Page ${i + 1} is not a supported image (JPEG, PNG or WebP), or it is too large.`, 400, "invalid_image");
    return img;
  });
}

const escapeLike = (s: string) => s.replace(/[\\%_]/g, (c) => `\\${c}`);

/** An existing purchase with this invoice number from the same supplier (or, direct, the same vendor). */
export async function findDuplicate(
  storeId: string,
  who: { supplierId: string | null; vendorName: string | null },
  invoiceNumber: string | null
): Promise<InvoiceScan["checks"]["duplicate"]> {
  const inv = invoiceNumber?.trim();
  if (!inv) return null;
  if (who.supplierId) {
    const { data } = await supabaseAdmin
      .from("pos_purchase_orders")
      .select("id,invoice_number,invoice_date,order_date")
      .eq("store_id", storeId)
      .eq("supplier_id", who.supplierId)
      .ilike("invoice_number", escapeLike(inv))
      .neq("status", "cancelled")
      .order("created_at", { ascending: false })
      .limit(1);
    const r = data?.[0] as any;
    return r ? { kind: "supplier", id: r.id, invoice_number: r.invoice_number, date: String(r.invoice_date ?? r.order_date).slice(0, 10) } : null;
  }
  const vendor = who.vendorName?.trim() ?? "";
  let q = supabaseAdmin
    .from("pos_direct_purchases")
    .select("id,invoice_number,invoice_date,purchase_date")
    .eq("store_id", storeId)
    .ilike("invoice_number", escapeLike(inv));
  q = vendor ? q.ilike("vendor_name", escapeLike(vendor)) : q.is("vendor_name", null);
  const { data } = await q.order("created_at", { ascending: false }).limit(1);
  const r = data?.[0] as any;
  return r ? { kind: "direct", id: r.id, invoice_number: r.invoice_number, date: String(r.invoice_date ?? r.purchase_date).slice(0, 10) } : null;
}

type ScanRow = {
  id: string;
  store_id: string;
  status: InvoiceScan["status"];
  source: ScanSource;
  page_paths: string[];
  page_sizes: { width: number; height: number }[];
  result: Omit<InvoiceScan, "id" | "status" | "error" | "source" | "created_at" | "pages"> | null;
  ocr: unknown;
  error: string | null;
  created_at: string;
};

const emptyResult = (): NonNullable<ScanRow["result"]> => ({
  ocr_used: false,
  kind_suggestion: "direct",
  header: {
    supplier_name: null, supplier_tax_id: null, supplier_rc: null, supplier_phone: null,
    invoice_number: null, invoice_date: null, total_ht: null, total_tva: null, total_ttc: null,
    tva_rate: null, amount_paid: null, boxes: {},
  },
  supplier_match: null,
  checks: { lines_total: 0, lines_match_total: null, duplicate: null },
  lines: [],
});

/** The API payload for a stored scan, with fresh signed page URLs (10 min). */
export async function buildScanPayload(row: ScanRow): Promise<InvoiceScan> {
  let urls: string[] = [];
  if (row.page_paths?.length) {
    const { data } = await supabaseAdmin.storage.from(BUCKET).createSignedUrls(row.page_paths, 600);
    urls = row.page_paths.map((_, i) => data?.[i]?.signedUrl ?? "");
  }
  return {
    ...(row.result ?? emptyResult()),
    id: row.id,
    status: row.status,
    error: row.error,
    source: row.source,
    created_at: row.created_at,
    pages: (row.page_sizes ?? []).map((s, i) => ({ url: urls[i] ?? "", width: s.width, height: s.height })),
  };
}

export const SCAN_COLUMNS = "id,store_id,status,source,page_paths,page_sizes,result,ocr,error,created_at";

export async function loadScanRow(storeId: string, id: string): Promise<ScanRow | null> {
  const { data, error } = await supabaseAdmin.from("pos_invoice_scans").select(SCAN_COLUMNS).eq("id", id).eq("store_id", storeId).maybeSingle();
  if (error) {
    if (error.code === "22P02") return null; // not a uuid
    throw new Error(error.message);
  }
  return (data as ScanRow | null) ?? null;
}

/** Remove the stored page files of scans. Best effort. */
export async function removePages(paths: string[]) {
  if (!paths.length) return;
  const { error } = await supabaseAdmin.storage.from(BUCKET).remove(paths);
  if (error) console.error("[invoice-scan] remove pages:", error.message);
}

/** Lazy cleanup: this store's unsaved scans older than 7 days go, with their files. */
export async function cleanupOldScans(storeId: string) {
  try {
    const cutoff = new Date(Date.now() - SCAN_TTL_DAYS * 86_400_000).toISOString();
    const { data } = await supabaseAdmin
      .from("pos_invoice_scans")
      .select("id,page_paths")
      .eq("store_id", storeId)
      .neq("status", "saved")
      .lt("created_at", cutoff)
      .limit(50);
    const rows = (data ?? []) as { id: string; page_paths: string[] }[];
    if (!rows.length) return;
    await removePages(rows.flatMap((r) => r.page_paths ?? []));
    await supabaseAdmin.from("pos_invoice_scans").delete().in("id", rows.map((r) => r.id));
  } catch (e: any) {
    console.error("[invoice-scan] cleanup:", e?.message);
  }
}

/** Store the pages, read them, persist. Throws ScanError (400 / 501 / 502); 502s keep a `failed` row (error.scanId). */
export async function createScan(who: Principal, pageUrls: string[], source: ScanSource): Promise<InvoiceScan> {
  const images = parsePages(pageUrls);
  await assertAiAvailable();
  await cleanupOldScans(who.storeId);

  const scanId = randomUUID();
  const paths = images.map((img, i) => `${who.storeId}/${scanId}/${i + 1}.${EXT[img.mimeType]}`);
  const { error: insErr } = await supabaseAdmin.from("pos_invoice_scans").insert({
    id: scanId,
    store_id: who.storeId,
    status: "failed",
    source,
    page_paths: [],
    staff_id: who.staffId,
    actor_user_id: who.actorId,
  });
  if (insErr) throw new Error(insErr.message);

  const fail = async (e: ScanError): Promise<never> => {
    await supabaseAdmin.from("pos_invoice_scans").update({ status: "failed", error: e.message }).eq("id", scanId);
    e.scanId = scanId;
    throw e;
  };

  try {
    for (let i = 0; i < images.length; i++) {
      const { error } = await supabaseAdmin.storage
        .from(BUCKET)
        .upload(paths[i], Buffer.from(images[i].base64, "base64"), { contentType: images[i].mimeType, upsert: false });
      if (error) throw new Error(`upload: ${error.message}`);
    }
    await supabaseAdmin.from("pos_invoice_scans").update({ page_paths: paths }).eq("id", scanId);

    // 1. OCR (when a Vision key is set), else AI-only.
    let words: OcrWord[] = [];
    let sizes = images.map((img) => imageSize(Buffer.from(img.base64, "base64")) ?? { width: 0, height: 0 });
    const ocrUsed = !!env.GOOGLE_VISION_API_KEY;
    if (env.GOOGLE_VISION_API_KEY) {
      const ocr = await runOcr(images, env.GOOGLE_VISION_API_KEY);
      words = ocr.words;
      sizes = sizes.map((s, i) => (s.width > 0 ? s : ocr.sizes[i]));
    }

    // 2. LLM over the photos + numbered words.
    const { invoice, model } = await extractInvoice(pageUrls, words);

    // 3. Reconcile, 4. match.
    const rec = reconcile(invoice, words);
    const suppliers = await loadSuppliers(who.storeId);
    const supplier = matchSupplier(rec.header, suppliers);
    const matches = await matchLines(who.storeId, { supplierId: supplier?.supplier_id ?? null, vendorName: rec.header.supplier_name }, rec.lines);
    const lines = rec.lines.map((l, i) => {
      const { barcode: _b, ...rest } = l;
      const { match, alias_pack } = matches[i];
      // A remembered pack size wins when the wording itself names none.
      if (alias_pack && l.pack_size === 1 && l.quantity != null) {
        const p = applyPack(l.quantity, l.unit_price, alias_pack);
        return { ...rest, pack_size: alias_pack, ...p, match };
      }
      return { ...rest, match };
    });
    const duplicate = await findDuplicate(
      who.storeId,
      { supplierId: supplier?.supplier_id ?? null, vendorName: rec.header.supplier_name },
      rec.header.invoice_number
    );

    const result = {
      ocr_used: ocrUsed,
      kind_suggestion: supplier ? ("supplier" as const) : ("direct" as const),
      header: rec.header,
      supplier_match: supplier,
      checks: { lines_total: rec.lines_total, lines_match_total: rec.lines_match_total, duplicate },
      lines,
    };
    const { data: row, error } = await supabaseAdmin
      .from("pos_invoice_scans")
      .update({ status: "ready", error: null, ocr: ocrUsed ? words : null, result, model, page_sizes: sizes })
      .eq("id", scanId)
      .select(SCAN_COLUMNS)
      .single();
    if (error || !row) throw new Error(error?.message ?? "persist failed");
    return buildScanPayload(row as ScanRow);
  } catch (e: any) {
    if (e instanceof ScanError) {
      if (e.status === 502) return fail(e);
      // 400 / 501: nothing worth keeping.
      await removePages(paths);
      await supabaseAdmin.from("pos_invoice_scans").delete().eq("id", scanId);
      throw e;
    }
    console.error("[invoice-scan] pipeline:", e?.message);
    return fail(new ScanError("The invoice could not be processed. Try again or enter it by hand.", 502, "ai_failed"));
  }
}
