// Staff catalog / store decisions as plain functions, shared by the admin
// routes (src/routes/merchant/admin-*.ts) and the staff MCP write tools
// (src/mcp/tools/catalog-actions.ts). Each decision is split in two:
//   plan*  — load the current rows and run the pure rules; writes nothing
//            (the MCP dry-run uses it);
//   apply* — plan, then write with optimistic concurrency and notify the
//            store owner. The routes and the MCP tools both call these, so a
//            decision has the same side effects whoever triggers it.
import { isLeavingBlink } from "./account-deletion";
import {
  catalogReviewCopy,
  catalogReviewHref,
  packDecisionKind,
  type CatalogReviewEvent,
} from "./catalog-review-copy";
import { libraryRowFromProduct, pickLibraryCategory, promoteBlocker, type PromoteProduct } from "./library-promote";
import { createNotification } from "./notifications";
import { isStale } from "./pack-admin";
import { resolveStaffPackReview, type StaffPackReview, type StaffPackColumns } from "./pack-review";
import { priceAttribution, withoutPriceAttribution } from "./price-history";
import {
  resolveStaffProductReview,
  type StaffProductDecision,
  type StaffProductReview,
  type StaffReviewFailure,
  type StaffReviewState,
} from "./product-review";
import { storeDocumentCopy } from "./store-document-copy";
import {
  documentsStatus,
  resolveStoreDocumentReview,
  type StoreDocumentNotification,
  type StoreDocumentReviewBody,
  type StoreDocumentReviewErrorCode,
} from "./store-documents";
import { resolveStaffStoreReview, type StoreReviewFailure } from "./store-review";
import { storeReviewCopy, storeReviewHref, type StoreReviewStatus } from "./store-review-copy";
import { supabaseAdmin } from "./supabase";

type Row = Record<string, any>;
type StoreLite = { id: string; name: string; owner_id: string | null } | null;

export type NotFound = { ok: false; status: 404; error: string; code?: undefined };
const notFound = (what: string): NotFound => ({ ok: false, status: 404, error: `${what} not found` });

export type StaleFailure = { ok: false; status: 409; code: "stale"; error: string };
const stale = (what: string): StaleFailure => ({
  ok: false,
  status: 409,
  code: "stale",
  error: `This ${what} changed while you were ${what === "store" ? "reviewing" : "editing"} it. Reload and try again.`,
});

// ─── Product / price suggestion review ───────────────────────────────

export type ProductReviewPlan =
  | { ok: true; product: Row; store: StoreLite; columns: Record<string, unknown>; decisions: StaffProductDecision[]; noop: boolean }
  | NotFound
  | StaffReviewFailure;

export async function planProductReview(id: string, body: StaffProductReview): Promise<ProductReviewPlan> {
  const { data: row } = await supabaseAdmin
    .from("store_products")
    .select("*, store:stores(id, name, owner_id)")
    .eq("id", id)
    .maybeSingle();
  if (!row) return notFound("Product");
  const { store, ...product } = row as Row & { store: StoreLite };
  const review = resolveStaffProductReview(product as StaffReviewState, body);
  if (!review.ok) return review;
  return {
    ok: true,
    product,
    store,
    columns: review.columns,
    decisions: review.decisions,
    noop: Object.keys(review.columns).length === 0,
  };
}

/** One catalog decision to the store owner, as an in-app alert + push (best effort). */
export function notifyCatalogOwner(
  ownerId: string,
  event: CatalogReviewEvent,
  payload: Record<string, unknown>,
  staffId: string
) {
  const { en, fr, ar } = catalogReviewCopy(event);
  return createNotification({
    userId: ownerId,
    role: "merchant",
    type: "alert",
    title: en.title,
    description: en.description,
    contentEng: en,
    contentFr: fr,
    contentAr: ar,
    href: catalogReviewHref(event),
    payload: { kind: event.kind, ...payload },
    createdBy: staffId,
  }).catch(() => null);
}

export type ProductReviewResult = { ok: true; product: Row; changed: boolean } | NotFound | StaffReviewFailure | StaleFailure;

export async function applyProductReview(staffId: string, id: string, body: StaffProductReview): Promise<ProductReviewResult> {
  const plan = await planProductReview(id, body);
  if (!plan.ok) return plan;
  const { product, store, columns, decisions } = plan;
  // Nothing to change (e.g. approving an approved product): no write, no notification.
  if (plan.noop) return { ok: true, product: withoutPriceAttribution(product) as Row, changed: false };

  const { data, error } = await supabaseAdmin
    .from("store_products")
    // Accepting a suggestion moves the live price: log it as staff's.
    .update({ ...columns, ...priceAttribution(columns, "staff", staffId) })
    .eq("id", id)
    .eq("updated_at", product.updated_at)
    .select()
    .maybeSingle();
  if (error) throw new Error(`[catalog-review] product update failed: ${error.message}`);
  if (!data) return stale("item");

  if (store?.owner_id) {
    const note = (columns.review_note as string | null | undefined) ?? null;
    const suggested = product.suggested_price != null ? Number(product.suggested_price) : null;
    const base = { product_id: product.id, store_id: store.id, store_name: store.name, suggested_price: suggested };
    for (const kind of decisions) {
      const event: CatalogReviewEvent =
        kind === "price_accepted"
          ? { kind, product_id: product.id, product: product.title, price: Number(data.price) }
          : kind === "pricing_flagged"
            ? { kind, product_id: product.id, product: product.title, suggested, price: Number(data.price), note }
            : kind === "product_rejected"
              ? { kind, product_id: product.id, product: product.title, store: store.name, note }
              : { kind, product_id: product.id, product: product.title, store: store.name };
      await notifyCatalogOwner(
        store.owner_id,
        event,
        { ...base, price: Number(data.price), note: kind === "product_rejected" || kind === "pricing_flagged" ? note : null },
        staffId
      );
    }
  }
  return { ok: true, product: withoutPriceAttribution(data) as Row, changed: true };
}

// ─── Pack review ─────────────────────────────────────────────────────

export type PackReviewPlan =
  | { ok: true; before: Row; store: StoreLite; columns: StaffPackColumns; kind: ReturnType<typeof packDecisionKind> }
  | NotFound
  | StaffReviewFailure;

export async function planPackReview(id: string, body: StaffPackReview): Promise<PackReviewPlan> {
  const { data: before } = await supabaseAdmin
    .from("store_packs")
    .select("id, name, status, review_note, updated_at, store:stores(id, name, owner_id)")
    .eq("id", id)
    .maybeSingle();
  if (!before) return notFound("Pack");
  const decision = resolveStaffPackReview(before as any, body);
  if (!decision.ok) return decision;
  const kind = packDecisionKind(before as any, {
    status: decision.columns.status,
    note: decision.columns.review_note,
  });
  return { ok: true, before, store: (before as unknown as { store: StoreLite }).store, columns: decision.columns, kind };
}

export type PackReviewResult = { ok: true; pack: Row } | NotFound | StaffReviewFailure | StaleFailure;

export async function applyPackReview(staffId: string, id: string, body: StaffPackReview): Promise<PackReviewResult> {
  const plan = await planPackReview(id, body);
  if (!plan.ok) return plan;
  const { before, store, columns, kind } = plan;
  const { data, error } = await supabaseAdmin
    .from("store_packs")
    .update(columns)
    .eq("id", id)
    .eq("updated_at", before.updated_at)
    .select()
    .maybeSingle();
  if (error) throw new Error(`[catalog-review] pack update failed: ${error.message}`);
  if (!data) return stale("item");

  if (kind && store?.owner_id) {
    const reviewNote = columns.review_note;
    const event: CatalogReviewEvent =
      kind === "pack_approved"
        ? { kind, pack_id: data.id, pack: data.name, store: store.name }
        : { kind, pack_id: data.id, pack: data.name, store: store.name, note: reviewNote };
    await notifyCatalogOwner(
      store.owner_id,
      event,
      { pack_id: data.id, store_id: store.id, store_name: store.name, note: kind === "pack_approved" ? null : reviewNote },
      staffId
    );
  }
  return { ok: true, pack: data };
}

// ─── Staff pack delete ───────────────────────────────────────────────

type StaffPackEdit = Extract<
  CatalogReviewEvent["kind"],
  "pack_created_by_staff" | "pack_updated_by_staff" | "pack_deleted_by_staff" | "pack_approved"
>;

/**
 * A staff pack edit to the store owner, as an in-app alert + push. Not
 * awaited: the write is done, and a slow push provider mustn't hold the
 * response. Best effort: a failure is logged, never thrown.
 */
export function notifyPackOwner(store: StoreLite, kind: StaffPackEdit, pack: { id: string; name: string }, staffId: string) {
  const ownerId = store?.owner_id;
  if (!store || !ownerId) return;
  const send = async () => {
    const event: CatalogReviewEvent = { kind, pack_id: pack.id, pack: pack.name, store: store.name };
    const { en, fr, ar } = catalogReviewCopy(event);
    await createNotification({
      userId: ownerId,
      role: "merchant",
      type: "alert",
      title: en.title,
      description: en.description,
      contentEng: en,
      contentFr: fr,
      contentAr: ar,
      href: catalogReviewHref(event),
      payload: { kind, pack_id: pack.id, pack_name: pack.name, store_id: store.id, store_name: store.name },
      createdBy: staffId,
    });
  };
  void send().catch((err) => {
    console.error(`[admin-packs] ${kind} notification failed:`, err instanceof Error ? err.message : err);
  });
}

export async function loadPackForDelete(id: string) {
  const { data } = await supabaseAdmin
    .from("store_packs")
    .select("id, name, status, updated_at, store:stores(id, name, owner_id)")
    .eq("id", id)
    .maybeSingle();
  return (data as unknown as (Row & { store: StoreLite }) | null) ?? null;
}

export type PackDeleteResult = { ok: true } | NotFound | StaleFailure;

/** `expected` = the pack's updated_at the editor saw (omit to delete whatever is there). */
export async function applyPackDelete(
  staffId: string,
  id: string,
  expected: string | undefined
): Promise<PackDeleteResult> {
  const row = await loadPackForDelete(id);
  if (!row) return notFound("Pack");
  if (isStale(row.updated_at, expected)) return stale("pack");

  // With an expected timestamp, only delete the row the editor saw.
  let query = supabaseAdmin.from("store_packs").delete().eq("id", id);
  if (expected !== undefined) query = query.eq("updated_at", row.updated_at);
  const { data: deleted, error } = await query.select("id");
  if (error) throw new Error(`[admin-packs] pack delete failed: ${error.message}`);
  if (!deleted?.length) return expected !== undefined ? stale("pack") : notFound("Pack");

  notifyPackOwner(row.store, "pack_deleted_by_staff", row as unknown as { id: string; name: string }, staffId);
  return { ok: true };
}

// ─── Store review ────────────────────────────────────────────────────

export type StoreReviewBody = { status: "active" | "inactive"; note?: string; expected_updated_at?: string };

export type StoreReviewPlan =
  | { ok: true; before: Row; columns: Row | null }
  | NotFound
  | StoreReviewFailure;

export async function planStoreReview(staffId: string, id: string, body: StoreReviewBody): Promise<StoreReviewPlan> {
  const { data: before } = await supabaseAdmin.from("stores").select("*").eq("id", id).maybeSingle();
  if (!before) return notFound("Store");
  // Only an approval depends on it; no owner = nobody leaving.
  const leaving = body.status === "active" && !!before.owner_id && (await isLeavingBlink(before.owner_id, "merchant"));
  const decision = resolveStaffStoreReview(before, body, { leaving }, { id: staffId, now: new Date() });
  if (!decision.ok) return decision;
  return { ok: true, before, columns: (decision.columns as Row | null) ?? null };
}

export const withDocumentsStatus = <T extends { documents?: unknown; document_review?: unknown }>(row: T) => ({
  ...row,
  documents_status: documentsStatus(row.documents, row.document_review),
});

export type StoreReviewResult =
  | { ok: true; store: ReturnType<typeof withDocumentsStatus<Row>>; changed: boolean }
  | NotFound
  | StoreReviewFailure
  | StaleFailure;

export async function applyStoreReview(staffId: string, id: string, body: StoreReviewBody): Promise<StoreReviewResult> {
  const plan = await planStoreReview(staffId, id, body);
  if (!plan.ok) return plan;
  const { before, columns } = plan;
  // Nothing to change (e.g. approving a live store): no write, no notification.
  if (!columns) return { ok: true, store: withDocumentsStatus(before), changed: false };

  const { data, error } = await supabaseAdmin
    .from("stores")
    .update(columns)
    .eq("id", id)
    .eq("updated_at", before.updated_at)
    .select()
    .maybeSingle();
  if (error) throw new Error(`[store-review] store update failed: ${error.message}`);
  if (!data) return stale("store");

  const note = columns.review_note;
  const copy = storeReviewCopy({
    name: before.name,
    from: before.status as StoreReviewStatus,
    to: columns.status,
    note,
  });
  if (copy && before.owner_id) {
    await createNotification({
      userId: before.owner_id,
      role: "merchant",
      type: "alert",
      title: copy.en.title,
      description: copy.en.description,
      contentEng: copy.en,
      contentFr: copy.fr,
      contentAr: copy.ar,
      href: storeReviewHref(id),
      payload: { kind: copy.kind, store_id: id, store_name: before.name, note },
      createdBy: staffId,
    }).catch(() => null);
  }
  return { ok: true, store: withDocumentsStatus(data), changed: true };
}

// ─── Store document verdict ──────────────────────────────────────────

export type DocumentReviewFailure = { ok: false; status: 400 | 409; code: StoreDocumentReviewErrorCode; error: string };

export type DocumentReviewPlan =
  | { ok: true; before: Row; review: unknown | null; notify: StoreDocumentNotification | null }
  | NotFound
  | DocumentReviewFailure;

export async function planDocumentReview(staffId: string, id: string, body: StoreDocumentReviewBody): Promise<DocumentReviewPlan> {
  const { data: before } = await supabaseAdmin.from("stores").select("*").eq("id", id).maybeSingle();
  if (!before) return notFound("Store");
  const decision = resolveStoreDocumentReview(before, body, { id: staffId, now: new Date() });
  if (!decision.ok) return decision;
  return { ok: true, before, review: decision.review, notify: decision.notify };
}

export type DocumentReviewResult =
  | { ok: true; store: ReturnType<typeof withDocumentsStatus<Row>>; changed: boolean }
  | NotFound
  | DocumentReviewFailure
  | StaleFailure;

export async function applyDocumentReview(staffId: string, id: string, body: StoreDocumentReviewBody): Promise<DocumentReviewResult> {
  const plan = await planDocumentReview(staffId, id, body);
  if (!plan.ok) return plan;
  const { before, review, notify } = plan;
  // Same verdict on the same value: no write, no notification.
  if (!review) return { ok: true, store: withDocumentsStatus(before), changed: false };

  // updated_at guard: the documents verified are the ones read above.
  const { data, error } = await supabaseAdmin
    .from("stores")
    .update({ document_review: review })
    .eq("id", id)
    .eq("updated_at", before.updated_at)
    .select()
    .maybeSingle();
  if (error) throw new Error(`[store-review] document review failed: ${error.message}`);
  if (!data) return stale("store");

  if (notify && before.owner_id) {
    const reason = body.status === "rejected" ? body.reason?.trim() || null : null;
    const copy = storeDocumentCopy({ kind: notify, name: before.name, document: body.document, reason });
    await createNotification({
      userId: before.owner_id,
      role: "merchant",
      type: "alert",
      title: copy.en.title,
      description: copy.en.description,
      contentEng: copy.en,
      contentFr: copy.fr,
      contentAr: copy.ar,
      href: storeReviewHref(id),
      payload:
        copy.kind === "store_document_rejected"
          ? { kind: copy.kind, store_id: id, store_name: before.name, document: body.document, note: reason }
          : { kind: copy.kind, store_id: id, store_name: before.name },
      createdBy: staffId,
    }).catch(() => null);
  }
  return { ok: true, store: withDocumentsStatus(data), changed: true };
}

// ─── Promote a reviewed product into the Blink Library ───────────────

/** Everything staff see of a library row (status + provenance on top of the merchant columns). */
export const LIBRARY_ADMIN_COLUMNS =
  "id, name_en, name_fr, name_ar, description_en, description_fr, description_ar, barcode, brand, category, unit, sold_by, photos, status, source, source_ref, store_count";

export type PromoteInput = {
  name_en?: string;
  name_fr?: string;
  name_ar?: string;
  description_en?: string;
  description_fr?: string;
  description_ar?: string;
  category?: string;
  status?: "published" | "draft";
  link_library_product_id?: string;
};

export type PromoteFailure =
  | NotFound
  | { ok: false; status: 409; code: "not_approved" | "already_in_library"; error: string; library_product?: undefined }
  | { ok: false; status: 400; code: "category_required"; error: string; library_product?: undefined }
  | { ok: false; status: 409; code: "library_duplicate"; error: string; library_product: Row };

export type PromotePlan =
  | { ok: true; mode: "link"; product: Row; library_product: Row }
  | { ok: true; mode: "create"; product: Row; category: string }
  | PromoteFailure;

/** Keep the library's "stores stocking this item" metric in step (like products-create). */
async function refreshStoreCount(libraryId: string) {
  const { count } = await supabaseAdmin
    .from("store_products")
    .select("id", { count: "exact", head: true })
    .eq("library_product_id", libraryId);
  await supabaseAdmin
    .from("library_products")
    .update({ store_count: count ?? 0 })
    .eq("id", libraryId);
}

async function duplicateOf(barcode: string): Promise<PromoteFailure | null> {
  const { data: dup } = await supabaseAdmin
    .from("library_products")
    .select(LIBRARY_ADMIN_COLUMNS)
    .eq("barcode", barcode.trim())
    .limit(1)
    .maybeSingle();
  return dup
    ? {
        ok: false,
        status: 409,
        code: "library_duplicate",
        error: "A library product already has this barcode — link it instead.",
        library_product: dup as unknown as Row,
      }
    : null;
}

export async function planPromoteToLibrary(id: string, body: PromoteInput): Promise<PromotePlan> {
  const { data: product } = await supabaseAdmin.from("store_products").select("*").eq("id", id).maybeSingle();
  if (!product) return notFound("Product");
  const p = product as unknown as PromoteProduct;

  const blocked = promoteBlocker(p);
  if (blocked) return { ok: false, status: 409, ...blocked };

  if (body.link_library_product_id) {
    const { data: lib } = await supabaseAdmin
      .from("library_products")
      .select(LIBRARY_ADMIN_COLUMNS)
      .eq("id", body.link_library_product_id)
      .maybeSingle();
    if (!lib) return notFound("Library product");
    return { ok: true, mode: "link", product: product as Row, library_product: lib as unknown as Row };
  }

  if ((p.barcode ?? "").trim()) {
    const dup = await duplicateOf(p.barcode as string);
    if (dup) return dup;
  }
  const { data: cats } = await supabaseAdmin.from("library_categories").select("name_en");
  const category = pickLibraryCategory(
    body.category,
    p.category,
    (cats ?? []).map((r: { name_en: string }) => r.name_en).filter(Boolean)
  );
  if (!category) {
    return {
      ok: false,
      status: 400,
      code: "category_required",
      error: "Pick a Blink Library category: the product's category is not one of them.",
    };
  }
  return { ok: true, mode: "create", product: product as Row, category };
}

export type PromoteResult =
  | { ok: true; linked: boolean; library_product: Row }
  | PromoteFailure;

export async function applyPromoteToLibrary(id: string, body: PromoteInput): Promise<PromoteResult> {
  const plan = await planPromoteToLibrary(id, body);
  if (!plan.ok) return plan;
  const p = plan.product as unknown as PromoteProduct;

  if (plan.mode === "link") {
    const lib = plan.library_product;
    const { error } = await supabaseAdmin
      .from("store_products")
      .update({ library_product_id: lib.id })
      .eq("id", id)
      .is("library_product_id", null); // never re-point an already linked product
    if (error) throw new Error(`[admin-library] link failed: ${error.message}`);
    await refreshStoreCount(lib.id);
    const { data: linked } = await supabaseAdmin
      .from("library_products")
      .select(LIBRARY_ADMIN_COLUMNS)
      .eq("id", lib.id)
      .single();
    return { ok: true, linked: true, library_product: linked as unknown as Row };
  }

  const { data: created, error } = await supabaseAdmin
    .from("library_products")
    .insert(libraryRowFromProduct(p, body, plan.category))
    .select(LIBRARY_ADMIN_COLUMNS)
    .single();
  if (error) {
    // Lost a race on the unique barcode index.
    if (error.code === "23505") {
      const dup = await duplicateOf(p.barcode ?? "");
      if (dup) return dup;
    }
    throw new Error(`[admin-library] insert failed: ${error.message}`);
  }
  const lib = created as unknown as Row;
  const { error: linkError } = await supabaseAdmin
    .from("store_products")
    .update({ library_product_id: lib.id })
    .eq("id", id)
    .is("library_product_id", null);
  if (linkError) throw new Error(`[admin-library] link failed: ${linkError.message}`);
  return { ok: true, linked: false, library_product: lib };
}
