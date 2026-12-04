// Catalog, stores & promotions write actions (+ private stores, library reads).
// Writes reuse the admin routes' code path (src/lib/staff-catalog-actions.ts,
// src/lib/staff-promotion-actions.ts): the same rules, optimistic concurrency
// and owner notifications as the dashboard.
import { z } from "zod";
import { storeReviewCopy, type StoreReviewStatus } from "../../lib/store-review-copy";
import { matchLibrary, withLibraryRows } from "../../lib/library-match";
import { documentsStatus, STORE_DOC_KEYS } from "../../lib/store-documents";
import { sanitizeSearch } from "../../lib/mcp-util";
import {
  applyCouponRevoke,
  applyPromotionAction,
  assertCodeFree,
  couponRevokeBlocker,
  loadCoupon,
  loadPromotion,
  promotionTransition,
} from "../../lib/staff-promotion-actions";
import {
  applyDocumentReview,
  applyPackDelete,
  applyPackReview,
  applyProductReview,
  applyPromoteToLibrary,
  applyStoreReview,
  LIBRARY_ADMIN_COLUMNS,
  loadPackForDelete,
  planDocumentReview,
  planPackReview,
  planProductReview,
  planPromoteToLibrary,
  planStoreReview,
} from "../../lib/staff-catalog-actions";
import { supabaseAdmin } from "../../lib/supabase";
import { defineTool, defineWriteTool, type ToolDef } from "../registry";
import { limitField, listResult, must, offsetField, page, uuidField } from "./_shared";

type Row = Record<string, any>;

const COMMERCE = ["commerce_admin"] as const;
const READ_ROLES = ["commerce_admin", "ops_admin"] as const;
// Mirrors routes/merchant/admin-review.ts (requireStaffRole("ops_admin", "hr_admin")).
const STORE_REVIEW_ROLES = ["ops_admin", "hr_admin"] as const;

const fullName = (u?: { first_name: string | null; last_name: string | null } | null) =>
  u ? [u.first_name, u.last_name].filter(Boolean).join(" ").trim() || null : null;

const noteField = z
  .string()
  .trim()
  .max(300)
  .optional()
  .describe("Shown to the merchant. Required when rejecting or taking down.");

/** Throw the route's refusal as a short human sentence. */
function refuse(r: { ok: false; error: string; code?: string }): never {
  throw new Error(r.code ? `${r.error} (${r.code})` : r.error);
}

// ─── Pure decision helpers (unit-tested) ─────────────────────────────

export type CatalogKind = "product" | "price_suggestion" | "pack";
export type CatalogDecision = "approve" | "reject";

/** The route body of a catalog decision. */
export function catalogReviewBody(kind: CatalogKind, decision: CatalogDecision, note?: string) {
  const n = note?.trim() || undefined;
  if (kind === "product") return { review_status: decision === "approve" ? ("approved" as const) : ("rejected" as const), note: n };
  if (kind === "price_suggestion") {
    return { suggestion_status: decision === "approve" ? ("accepted" as const) : ("rejected" as const), note: n };
  }
  return { status: decision === "approve" ? ("active" as const) : ("inactive" as const), note: n };
}

/** Rejecting needs a note (the route enforces it too; this fails fast with the same rule). */
export function catalogNoteError(decision: CatalogDecision, note?: string): string | null {
  return decision === "reject" && !note?.trim() ? "A note is required to reject (it is shown to the merchant)" : null;
}

export type StoreDecision = "approve" | "reject" | "deactivate";

/** reject = a store in review; deactivate = a live one. Both are status inactive + a note. */
export function storeDecisionBody(decision: StoreDecision, note?: string) {
  return { status: decision === "approve" ? ("active" as const) : ("inactive" as const), note: note?.trim() || undefined };
}

/** Is the decision the right verb for the store's current status? (null = fine) */
export function storeDecisionMismatch(status: string, decision: StoreDecision): string | null {
  if (decision === "reject" && status === "active") return "The store is live: use decision=deactivate to take it down";
  if (decision === "deactivate" && status === "under_review") return "The store is waiting for review: use decision=reject";
  return null;
}

const ACCESS_STATUSES = ["member", "pending", "declined", "blocked"] as const;

/** Exact per-status + unclaimed-phone counts for one store (head count queries: immune to the 1000-row cap). */
export async function storeAccessCounts(storeId: string): Promise<PrivateAccessCounts> {
  const base = () => supabaseAdmin.from("store_customers").select("id", { count: "exact", head: true }).eq("store_id", storeId);
  const [byStatus, unclaimed] = await Promise.all([
    Promise.all(ACCESS_STATUSES.map((st) => base().eq("status", st))),
    base().is("user_id", null),
  ]);
  const out: PrivateAccessCounts = { member: 0, pending: 0, declined: 0, blocked: 0, unclaimed_phone: 0 };
  ACCESS_STATUSES.forEach((st, i) => (out[st] = must(byStatus[i]).count ?? 0));
  out.unclaimed_phone = must(unclaimed).count ?? 0;
  return out;
}

export type PrivateAccessCounts = { member: number; pending: number; declined: number; blocked: number; unclaimed_phone: number };

/** Count store_customers rows by status; rows with no user yet are phone entries not claimed by an account. */
export function countStoreCustomers(rows: { status: string; user_id: string | null }[]): PrivateAccessCounts {
  const out: PrivateAccessCounts = { member: 0, pending: 0, declined: 0, blocked: 0, unclaimed_phone: 0 };
  for (const r of rows) {
    if (r.status in out) (out as Record<string, number>)[r.status]++;
    if (!r.user_id) out.unclaimed_phone++;
  }
  return out;
}

// ─── Read: private stores ────────────────────────────────────────────

const listPrivateStores = defineTool({
  name: "list_private_stores",
  title: "List private stores",
  description:
    "Merchant stores whose catalog is private (members only), newest first: status, owner, member / pending-request / blocked counts and whether an invite link exists (the code is never shown). Filters: status, q (name contains).",
  roles: [...READ_ROLES],
  input: {
    status: z.enum(["active", "inactive", "under_review"]).optional(),
    q: z.string().max(80).optional().describe("Store name contains"),
    limit: limitField,
    offset: offsetField,
  },
  handler: async (a) => {
    const { offset, from, to } = page(a);
    let q = supabaseAdmin
      .from("stores")
      .select("id, owner_id, name, status, is_open, city, wilaya, visibility, created_at", { count: "exact" })
      .eq("visibility", "private");
    if (a.status) q = q.eq("status", a.status);
    if (a.q && sanitizeSearch(a.q)) q = q.ilike("name", `%${sanitizeSearch(a.q)}%`);
    const { data, count } = must(await q.order("created_at", { ascending: false }).range(from, to));
    const stores = data as unknown as Row[];
    const ids = stores.map((s) => s.id as string);
    const [counts, inv] = ids.length
      ? await Promise.all([
          Promise.all(ids.map((id) => storeAccessCounts(id))),
          supabaseAdmin.from("store_invites").select("store_id, created_at").in("store_id", ids),
        ])
      : [[] as PrivateAccessCounts[], { data: [] }];
    const byStore = new Map(ids.map((id, i) => [id, counts[i]]));
    const invites = new Map(((inv.data ?? []) as Row[]).map((r) => [r.store_id as string, r.created_at as string]));
    const items = stores.map((s) => ({
      ...s,
      access: byStore.get(s.id),
      invite: invites.has(s.id) ? { exists: true, created_at: invites.get(s.id) } : { exists: false },
    }));
    return { data: listResult(items, count, offset), rowCount: items.length };
  },
});

const getStoreAccess = defineTool({
  name: "get_store_access",
  title: "Get private store access",
  description:
    "Who may see one private store's catalog: members, pending access requests, declined and blocked customers (name, status, how they joined, decided_at; no phone) plus counts and invite status (never the code). Filter by status.",
  roles: [...READ_ROLES],
  input: {
    store_id: uuidField("Store id"),
    status: z.enum(["member", "pending", "declined", "blocked"]).optional(),
    limit: limitField,
    offset: offsetField,
  },
  handler: async (a) => {
    const { offset, from, to } = page(a);
    const { data: store } = must(
      await supabaseAdmin.from("stores").select("id, name, status, visibility, owner_id").eq("id", a.store_id).maybeSingle()
    );
    if (!store) throw new Error("Store not found");
    let q = supabaseAdmin
      .from("store_customers")
      .select("id, user_id, status, source, added_by, decided_at, created_at", { count: "exact" })
      .eq("store_id", a.store_id);
    if (a.status) q = q.eq("status", a.status);
    const [list, counts, invite] = await Promise.all([
      q.order("created_at", { ascending: false }).range(from, to),
      storeAccessCounts(a.store_id),
      supabaseAdmin.from("store_invites").select("created_at").eq("store_id", a.store_id).maybeSingle(),
    ]);
    const { data, count } = must(list);
    const rows = data as unknown as Row[];
    const ids = [...new Set(rows.map((r) => r.user_id).filter(Boolean))] as string[];
    const names = new Map<string, string | null>();
    if (ids.length) {
      const { data: users } = must(await supabaseAdmin.from("users").select("id, first_name, last_name").in("id", ids));
      for (const u of users as Row[]) names.set(u.id, fullName(u as any));
    }
    const items = rows.map(({ user_id, added_by, ...r }) => ({
      ...r,
      customer: user_id ? { id: user_id, name: names.get(user_id) ?? null } : null, // null = phone entry with no account yet
      added_by_owner: added_by === (store as Row).owner_id,
    }));
    return {
      data: {
        store,
        counts,
        invite: invite.data ? { exists: true, created_at: (invite.data as Row).created_at } : { exists: false },
        ...listResult(items, count, offset),
      },
      rowCount: items.length,
    };
  },
});

// ─── Read: library categories, sources, matches ──────────────────────

const listLibraryCategories = defineTool({
  name: "list_library_categories",
  title: "List library categories",
  description:
    "Blink Library categories (en/fr/ar names, slug, status, sort order) with published / total product counts. Products reference a category by its English name; use it as `category` when promoting a product.",
  roles: [...READ_ROLES],
  input: { status: z.enum(["active", "inactive"]).optional() },
  handler: async (a) => {
    let q = supabaseAdmin
      .from("library_categories")
      .select("id, name_en, name_fr, name_ar, slug, status, sort_order, updated_at");
    if (a.status) q = q.eq("status", a.status);
    const { data } = must(await q.order("sort_order", { ascending: true }).order("name_en", { ascending: true }));
    const cats = data as unknown as Row[];
    const head = { count: "exact" as const, head: true };
    const items = await Promise.all(
      cats.map(async (c) => {
        const [total, published] = await Promise.all([
          supabaseAdmin.from("library_products").select("id", head).eq("category", c.name_en),
          supabaseAdmin.from("library_products").select("id", head).eq("category", c.name_en).eq("status", "published"),
        ]);
        return { ...c, products: { total: total.count ?? 0, published: published.count ?? 0 } };
      })
    );
    return { data: { items, total: items.length, next_offset: null }, rowCount: items.length };
  },
});

const listLibrarySources = defineTool({
  name: "list_library_sources",
  title: "List library sources",
  description:
    "Where Blink Library products came from: manual, seed, merchant (promoted by staff) and each scraper source, with product counts by status and the last update. Scrape runs are not stored in the database, only their imported rows.",
  roles: [...READ_ROLES],
  input: {},
  handler: async () => {
    const { getAvailableSources } = await import("../../scrapers/index.js");
    const sources = [...new Set(["manual", "seed", "merchant", ...getAvailableSources()])];
    const head = { count: "exact" as const, head: true };
    const items = await Promise.all(
      sources.map(async (source) => {
        const [total, published, draft, last] = await Promise.all([
          supabaseAdmin.from("library_products").select("id", head).eq("source", source),
          supabaseAdmin.from("library_products").select("id", head).eq("source", source).eq("status", "published"),
          supabaseAdmin.from("library_products").select("id", head).eq("source", source).eq("status", "draft"),
          supabaseAdmin
            .from("library_products")
            .select("updated_at")
            .eq("source", source)
            .order("updated_at", { ascending: false })
            .limit(1)
            .maybeSingle(),
        ]);
        const t = total.count ?? 0;
        return {
          source,
          scraper: source !== "manual" && source !== "seed" && source !== "merchant",
          products: { total: t, published: published.count ?? 0, draft: draft.count ?? 0, archived: t - (published.count ?? 0) - (draft.count ?? 0) },
          last_updated_at: (last.data as Row | null)?.updated_at ?? null,
        };
      })
    );
    return { data: { items, total: items.length, next_offset: null }, rowCount: items.length };
  },
});

const findLibraryMatches = defineTool({
  name: "find_library_matches",
  title: "Find library matches",
  description:
    "Library products similar to a merchant product (exact barcode, then name similarity), as the catalog review shows them. Use before promote_product_to_library to link instead of duplicating.",
  roles: [...READ_ROLES],
  input: { product_id: uuidField("store_products id") },
  handler: async ({ product_id }) => {
    const { data: product } = must(
      await supabaseAdmin.from("store_products").select("title, brand, barcode, library_product_id").eq("id", product_id).maybeSingle()
    );
    if (!product) throw new Error("Product not found");
    const p = product as Row;
    const hits = await matchLibrary({ barcode: p.barcode, name: p.title, brand: p.brand }, 5);
    const matches = await withLibraryRows<Row>(hits, LIBRARY_ADMIN_COLUMNS);
    const items = matches.map(({ photos, ...m }) => ({ ...m, has_image: Array.isArray(photos) && photos.length > 0 }));
    return {
      data: { product: { title: p.title, barcode: p.barcode || null, linked_library_product_id: p.library_product_id }, items, total: items.length, next_offset: null },
      rowCount: items.length,
    };
  },
});

// ─── Write: catalog review (product / price / pack) ──────────────────

const reviewCatalogItem = defineWriteTool({
  name: "review_catalog_item",
  title: "Review catalog item",
  description:
    "Approve or reject a pending product, a price suggestion or a pack (reject also takes a live pack down). Accepting a price moves the live price and logs it. Notifies the store owner. Rejecting needs a note.",
  roles: [...COMMERCE],
  destructive: true,
  input: {
    kind: z.enum(["product", "price_suggestion", "pack"]),
    id: uuidField("store_products id (product, price_suggestion) or store_packs id (pack)"),
    decision: z.enum(["approve", "reject"]),
    note: noteField,
  },
  preview: async (a) => {
    const bad = catalogNoteError(a.decision, a.note);
    if (bad) throw new Error(bad);
    const body = catalogReviewBody(a.kind, a.decision, a.note);
    if (a.kind === "pack") {
      const plan = await planPackReview(a.id, body as any);
      if (!plan.ok) refuse(plan);
      const before = plan.before;
      return {
        current: { pack: before.name, store: plan.store?.name ?? null, status: before.status, review_note: before.review_note },
        would: { status: plan.columns.status, review_note: plan.columns.review_note, reviewed_at: plan.columns.reviewed_at ? "now" : null },
        side_effects: plan.kind && plan.store?.owner_id ? [`notifies the store owner (${plan.kind})`] : ["no notification (nothing the merchant would notice changes)"],
      };
    }
    const plan = await planProductReview(a.id, body as any);
    if (!plan.ok) refuse(plan);
    const p = plan.product;
    const effects: string[] = [];
    if (!plan.noop && plan.store?.owner_id) effects.push(...plan.decisions.map((d) => `notifies the store owner (${d})`));
    if ("price" in plan.columns) effects.push(`writes a price-change row (staff): ${p.price} -> ${plan.columns.price} DZD`);
    return {
      current: {
        product: p.title,
        store: plan.store?.name ?? null,
        review_status: p.review_status,
        price: Number(p.price),
        suggested_price: p.suggested_price == null ? null : Number(p.suggested_price),
        suggestion_status: p.suggestion_status,
      },
      would: plan.noop ? { change: "nothing (already in that state)" } : plan.columns,
      side_effects: plan.noop ? [] : effects,
    };
  },
  apply: async (a, ctx) => {
    const bad = catalogNoteError(a.decision, a.note);
    if (bad) throw new Error(bad);
    const body = catalogReviewBody(a.kind, a.decision, a.note);
    if (a.kind === "pack") {
      const r = await applyPackReview(ctx.user.id, a.id, body as any);
      if (!r.ok) refuse(r);
      return { data: { pack: { id: r.pack.id, name: r.pack.name, status: r.pack.status, review_note: r.pack.review_note } }, rowCount: 1 };
    }
    const r = await applyProductReview(ctx.user.id, a.id, body as any);
    if (!r.ok) refuse(r);
    const p = r.product;
    return {
      data: {
        changed: r.changed,
        product: { id: p.id, title: p.title, review_status: p.review_status, price: Number(p.price), suggestion_status: p.suggestion_status, review_note: p.review_note },
      },
      rowCount: r.changed ? 1 : 0,
    };
  },
});

// ─── Write: stores ───────────────────────────────────────────────────

const storeSummary = (s: Row) => ({
  id: s.id,
  name: s.name,
  status: s.status,
  is_open: s.is_open,
  review_note: s.review_note,
});

const reviewStore = defineWriteTool({
  name: "review_store",
  title: "Review store",
  description:
    "Approve a store in review (opens it, clears its note, verifies its documents), reject one in review, or deactivate a live one (closes it; note required). Notifies the owner. Approval is refused while the owner is leaving Blink.",
  roles: [...STORE_REVIEW_ROLES],
  destructive: true,
  input: {
    store_id: uuidField("Store id"),
    decision: z.enum(["approve", "reject", "deactivate"]),
    note: noteField,
  },
  preview: async (a, ctx) => {
    const body = storeDecisionBody(a.decision, a.note);
    const plan = await planStoreReview(ctx.user.id, a.store_id, body);
    if (!plan.ok) refuse(plan);
    const b = plan.before;
    const mismatch = storeDecisionMismatch(b.status, a.decision);
    if (mismatch) throw new Error(mismatch);
    const copy = plan.columns
      ? storeReviewCopy({ name: b.name, from: b.status as StoreReviewStatus, to: plan.columns.status, note: plan.columns.review_note })
      : null;
    return {
      current: { store: storeSummary(b), documents: documentsStatus(b.documents, b.document_review) },
      would: plan.columns
        ? { status: plan.columns.status, is_open: plan.columns.is_open, review_note: plan.columns.review_note, verifies_documents: a.decision === "approve" }
        : { change: "nothing (already in that state)" },
      side_effects: copy && b.owner_id ? [`notifies the store owner (${copy.kind})`] : [],
    };
  },
  apply: async (a, ctx) => {
    const body = storeDecisionBody(a.decision, a.note);
    const plan = await planStoreReview(ctx.user.id, a.store_id, body);
    if (!plan.ok) refuse(plan);
    const mismatch = storeDecisionMismatch(plan.before.status, a.decision);
    if (mismatch) throw new Error(mismatch);
    const r = await applyStoreReview(ctx.user.id, a.store_id, body);
    if (!r.ok) refuse(r);
    return { data: { changed: r.changed, store: storeSummary(r.store) }, rowCount: r.changed ? 1 : 0 };
  },
});

const reviewStoreDocument = defineWriteTool({
  name: "review_store_document",
  title: "Review store document",
  description:
    "Verify or reject one store document (commercial register front/back, NIF, NIS) as currently uploaded. Rejecting needs a rejection_reason. Notifies the owner of a rejection, and when every required document becomes verified.",
  roles: [...STORE_REVIEW_ROLES],
  destructive: true,
  input: {
    store_id: uuidField("Store id"),
    document: z.enum(STORE_DOC_KEYS),
    verdict: z.enum(["verified", "rejected"]),
    rejection_reason: z.string().trim().max(300).optional().describe("Shown to the merchant. Required to reject."),
  },
  preview: async (a, ctx) => {
    const body = { document: a.document, status: a.verdict, reason: a.rejection_reason };
    const plan = await planDocumentReview(ctx.user.id, a.store_id, body);
    if (!plan.ok) refuse(plan);
    const b = plan.before;
    return {
      current: { store: b.name, documents: documentsStatus(b.documents, b.document_review) },
      would: plan.review ? { [a.document]: a.verdict, rejection_reason: a.verdict === "rejected" ? a.rejection_reason : null } : { change: "nothing (same verdict already recorded)" },
      side_effects: plan.review && plan.notify && b.owner_id ? [`notifies the store owner (${plan.notify})`] : [],
    };
  },
  apply: async (a, ctx) => {
    const r = await applyDocumentReview(ctx.user.id, a.store_id, { document: a.document, status: a.verdict, reason: a.rejection_reason });
    if (!r.ok) refuse(r);
    return {
      data: { changed: r.changed, store: storeSummary(r.store), documents: r.store.documents_status },
      rowCount: r.changed ? 1 : 0,
    };
  },
});

// ─── Write: packs ────────────────────────────────────────────────────

const deletePack = defineWriteTool({
  name: "delete_pack",
  title: "Delete pack",
  description:
    "Permanently delete a store's pack (order lines keep their own snapshot). To just hide it, use review_catalog_item reject instead. Notifies the store owner.",
  roles: [...COMMERCE],
  destructive: true,
  input: { pack_id: uuidField("store_packs id") },
  preview: async (a) => {
    const row = await loadPackForDelete(a.pack_id);
    if (!row) throw new Error("Pack not found");
    return {
      current: { pack: row.name, status: row.status, store: row.store?.name ?? null, updated_at: row.updated_at },
      would: { delete: true },
      side_effects: [row.store?.owner_id ? "notifies the store owner (pack_deleted_by_staff)" : "no owner to notify"],
    };
  },
  apply: async (a, ctx, preview) => {
    // Delete only the row the fresh preview saw: a pack edited since then is refused as stale.
    const seen = (preview.current as { updated_at?: string } | undefined)?.updated_at;
    const r = await applyPackDelete(ctx.user.id, a.pack_id, seen);
    if (!r.ok) refuse(r);
    return { data: { deleted: a.pack_id }, rowCount: 1 };
  },
});

// ─── Write: library ──────────────────────────────────────────────────

const promoteProductToLibrary = defineWriteTool({
  name: "promote_product_to_library",
  title: "Promote product to library",
  description:
    "Add an approved merchant product to the Blink Library (published by default) and link it, or link it to an existing library product (link_library_product_id). Barcode duplicates are refused: link instead. No notification.",
  roles: [...COMMERCE],
  input: {
    product_id: uuidField("store_products id (must be approved)"),
    link_library_product_id: uuidField("Link to this existing library product instead of creating one").optional(),
    category: z.string().trim().max(80).optional().describe("Library category English name (default: the product's own)"),
    status: z.enum(["published", "draft"]).optional().describe("Default published"),
    name_en: z.string().trim().max(200).optional(),
    name_fr: z.string().trim().max(200).optional(),
    name_ar: z.string().trim().max(200).optional(),
  },
  preview: async (a) => {
    const { product_id, reason: _r, confirm: _c, ...body } = a as Row;
    const plan = await planPromoteToLibrary(product_id, body);
    if (!plan.ok) {
      if (plan.code === "library_duplicate") {
        throw new Error(`${plan.error} Existing library product: ${plan.library_product.id} (${plan.library_product.name_en}).`);
      }
      refuse(plan);
    }
    const p = plan.product;
    const current = { product: p.title, barcode: p.barcode || null, category: p.category, review_status: p.review_status };
    return plan.mode === "link"
      ? {
          current,
          would: { links_to_library_product: { id: plan.library_product.id, name_en: plan.library_product.name_en } },
          side_effects: ["updates the library product's store_count"],
        }
      : {
          current,
          would: { creates_library_product: { name_en: body.name_en || p.title, category: plan.category, status: body.status ?? "published", source: "merchant" }, links_product: true },
          side_effects: ["inserts a library_products row", "links the store product to it"],
        };
  },
  apply: async (a) => {
    const { product_id, reason: _r, confirm: _c, ...body } = a as Row;
    const r = await applyPromoteToLibrary(product_id, body);
    if (!r.ok) {
      if (r.code === "library_duplicate") {
        throw new Error(`${r.error} Existing library product: ${r.library_product.id}. Call again with link_library_product_id.`);
      }
      refuse(r);
    }
    const { photos, ...lib } = r.library_product;
    return { data: { linked: r.linked, library_product: { ...lib, has_image: Array.isArray(photos) && photos.length > 0 } }, rowCount: 1 };
  },
});

// ─── Write: promotions & coupons ─────────────────────────────────────

const setPromotionState = defineWriteTool({
  name: "set_promotion_state",
  title: "Pause or archive promotion",
  description:
    "Pause, resume, archive or unarchive a promotion, like the dashboard's switches. Paused/archived promotions can no longer be claimed; already issued coupons stay valid. Nobody is notified. Unarchive is refused if another live promotion uses its code.",
  roles: [...COMMERCE],
  destructive: true,
  idempotent: true,
  input: {
    promotion_id: uuidField("promotions id"),
    action: z.enum(["pause", "resume", "archive", "unarchive"]),
  },
  preview: async (a) => {
    const p = await loadPromotion(a.promotion_id);
    if (!p) throw new Error("Promotion not found");
    const t = promotionTransition(p, a.action);
    if (!t.ok) throw new Error(t.error);
    if (a.action === "unarchive" && !t.noop) await assertCodeFree(p);
    return {
      current: { title: p.title, code: p.code, is_active: p.is_active, archived: !!p.archived_at },
      would: t.noop ? { change: `nothing (${t.label})` } : { change: t.label, ...t.columns },
      side_effects: [],
    };
  },
  apply: async (a) => {
    const r = await applyPromotionAction(a.promotion_id, a.action);
    const p = r.promotion;
    return {
      data: { changed: r.changed, promotion: p && { id: p.id, title: p.title, is_active: p.is_active, archived: !!p.archived_at } },
      rowCount: r.changed ? 1 : 0,
    };
  },
});

const revokeCoupon = defineWriteTool({
  name: "revoke_coupon",
  title: "Revoke coupon",
  description:
    "Revoke a customer's unused coupon so checkout refuses it (the note is stored on it). A used coupon cannot be revoked. Nobody is notified.",
  roles: [...COMMERCE],
  destructive: true,
  idempotent: true,
  input: {
    coupon_id: uuidField("customer_coupons id"),
    note: z.string().trim().min(3).max(300).describe("Why the coupon is revoked (stored on the coupon)"),
  },
  preview: async (a) => {
    const c = await loadCoupon(a.coupon_id);
    if (!c) throw new Error("Coupon not found");
    const b = couponRevokeBlocker(c);
    if (!b.ok) throw new Error(b.error);
    return {
      current: { title: c.title, source: c.source, expires_at: c.expires_at, revoked: !!c.revoked_at },
      would: b.noop ? { change: "nothing (already revoked)" } : { revoke: true, note: a.note },
      side_effects: b.noop ? [] : ["checkout refuses the coupon from now on", "records the staff member as issued_by"],
    };
  },
  apply: async (a, ctx) => {
    const r = await applyCouponRevoke(a.coupon_id, a.note, ctx.user.id);
    const c = r.coupon;
    return { data: { changed: r.changed, coupon: c && { id: c.id, title: c.title, revoked: !!c.revoked_at } }, rowCount: r.changed ? 1 : 0 };
  },
});

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const CATALOG_ACTION_TOOLS: ToolDef<any>[] = [
  listPrivateStores,
  getStoreAccess,
  listLibraryCategories,
  listLibrarySources,
  findLibraryMatches,
  reviewCatalogItem,
  reviewStore,
  reviewStoreDocument,
  deletePack,
  promoteProductToLibrary,
  setPromotionState,
  revokeCoupon,
];
