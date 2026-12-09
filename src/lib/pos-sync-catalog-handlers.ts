// Blink POS offline sync — product, category and stock operation handlers (stage 3A). Each calls the same code as
// its online endpoint (createProduct / updateProduct, the category menu helpers, pos_stock_change through
// pos_stock_adjust_offline). Registered by spreading CATALOG_SYNC_HANDLERS into SYNC_HANDLERS.
// Payloads, rules and outcomes are pure and live in pos-sync-catalog.ts.
import { createProduct, updateProduct, type ProductInput } from "../routes/pos/catalog/product-ops";
import { same, saveMenu } from "../routes/pos/catalog/categories";
import { categoryList, loadProduct } from "../routes/pos/catalog/shared";
import { notifyLowStock } from "./low-stock";
import { normalizeBarcodes } from "./pos-catalog";
import { parsePosDbError } from "./pos-sales";
import type { OpHandler } from "./pos-sync";
import { recordAlias, resolveAlias } from "./pos-sync-aliases";
import {
  adjustOutcome,
  canWriteCatalog,
  categoryDeletePayload,
  categorySavePayload,
  conflictOutcome,
  decideProductCreate,
  PRODUCT_FIELD_KINDS,
  productCreatePayload,
  productDeletePayload,
  productFieldValues,
  productUpdatePayload,
  rejectWithIssue,
  stockAdjustPayload,
} from "./pos-sync-catalog";
import { splitEdit, unchangedSince } from "./pos-sync-merge";
import { rpcErrorOutcome } from "./pos-sync-sales";
import { supabaseAdmin } from "./supabase";

export const CATALOG_SYNC_HANDLERS: Record<string, OpHandler> = {
  /**
   * A product made on a till. Same barcode as an existing product: the till's product is merged into it
   * (alias + info), nothing is created. Otherwise created through the online code with the till's id.
   */
  "product.create": async (ctx, payload) => {
    if (!canWriteCatalog(ctx.staffRole, ctx.staffPermissions)) return rejectWithIssue(ctx.opId, "product.create", "pos_role_denied", "Only the owner or a manager can add products.");
    const parsed = productCreatePayload.safeParse(payload);
    if (!parsed.success) return rejectWithIssue(ctx.opId, "product.create", "invalid_payload", parsed.error.issues[0]?.message ?? "Invalid product.");
    const p = parsed.data;
    if (await loadProduct(ctx.storeId, p.product_id)) return { status: "applied", result: { product_id: p.product_id, duplicate: true } };

    const codes = normalizeBarcodes(p.barcodes);
    const findExisting = async (): Promise<string | null> => {
      if (!codes.length) return null;
      const { data: hit, error: hitErr } = await supabaseAdmin.from("pos_barcodes").select("product_id").eq("store_id", ctx.storeId).eq("is_pack", false).in("code", codes).limit(1);
      if (hitErr) throw new Error(hitErr.message);
      return (hit?.[0]?.product_id as string | undefined) ?? null;
    };
    const { product_id, ...rest } = p;
    const decision = await decideProductCreate({
      findExisting,
      create: () => createProduct({ storeId: ctx.storeId, userId: ctx.actorUserId }, { ...rest, barcodes: codes, id: product_id } satisfies ProductInput),
    });
    if (decision.kind === "merged") {
      const existing = await loadProduct(ctx.storeId, decision.existingId);
      await recordAlias(ctx.storeId, "product", p.product_id, decision.existingId);
      return {
        status: "applied",
        result: { product_id: decision.existingId, merged: true },
        issues: [{ kind: "product_merged", severity: "info", details: { title: p.title, existing_title: existing?.title ?? p.title, barcode: codes[0] ?? "", entity_id: decision.existingId } }],
      };
    }
    if (decision.kind === "failed") return rejectWithIssue(ctx.opId, "product.create", decision.fail.code ?? "create_failed", decision.fail.error, { title: p.title });
    return { status: "applied", result: { product_id: decision.id } };
  },

  /** Field-by-field edit: see pos-sync-merge.ts. Goes through updateProduct, so the online price keeps Blink's review. */
  "product.update": async (ctx, payload) => {
    if (!canWriteCatalog(ctx.staffRole, ctx.staffPermissions)) return rejectWithIssue(ctx.opId, "product.update", "pos_role_denied", "Only the owner or a manager can edit products.");
    const parsed = productUpdatePayload.safeParse(payload);
    if (!parsed.success) return rejectWithIssue(ctx.opId, "product.update", "invalid_payload", parsed.error.issues[0]?.message ?? "Invalid edit.");
    const id = await resolveAlias(ctx.storeId, "product", parsed.data.product_id);
    const existing = await loadProduct(ctx.storeId, id);
    if (!existing) return rejectWithIssue(ctx.opId, "product.update", "product_not_found", "The product was deleted before this edit arrived.", { entity_id: id });

    const split = splitEdit(PRODUCT_FIELD_KINDS, productFieldValues(existing), parsed.data.base, parsed.data.changes);
    if (Object.keys(split.apply).length) {
      // No expected_updated_at: the per-field check above replaced it.
      const r = await updateProduct({ storeId: ctx.storeId, userId: ctx.actorUserId }, existing, split.apply as ProductInput);
      if (!r.ok) return rejectWithIssue(ctx.opId, "product.update", r.code ?? "update_failed", r.error, { title: existing.title, entity_id: id, field: r.field ?? null });
    }
    const out = conflictOutcome("product", { id, title: existing.title }, split.conflicts, [...Object.keys(split.apply), ...split.same]);
    // A different online price is a suggestion, not a change: tell the owner it went to review / was auto-accepted.
    if ("online_price" in split.apply) {
      const after = await loadProduct(ctx.storeId, id);
      if (after && Number(after.price) !== Number(split.apply.online_price)) {
        out.issues = [...(out.issues ?? []), { kind: "price_suggested", severity: "info", details: { entity_id: id, title: after.title, suggested: split.apply.online_price, current: Number(after.price) } }];
      }
    }
    return out;
  },

  /** Delete only when none of the fields the till knew changed; sales history keeps its lines (product_id -> null). */
  "product.delete": async (ctx, payload) => {
    if (!canWriteCatalog(ctx.staffRole, ctx.staffPermissions)) return rejectWithIssue(ctx.opId, "product.delete", "pos_role_denied", "Only the owner or a manager can delete products.");
    const parsed = productDeletePayload.safeParse(payload);
    if (!parsed.success) return rejectWithIssue(ctx.opId, "product.delete", "invalid_payload", parsed.error.issues[0]?.message ?? "Invalid delete.");
    const id = await resolveAlias(ctx.storeId, "product", parsed.data.product_id);
    const existing = await loadProduct(ctx.storeId, id);
    if (!existing) return { status: "applied", result: { already_gone: true } };
    const unchanged = unchangedSince(PRODUCT_FIELD_KINDS, productFieldValues(existing), parsed.data.base);
    if (!unchanged.ok) {
      return rejectWithIssue(ctx.opId, "product.delete", "changed_since", "The product was changed by someone else, so it was not deleted.", {
        entity: "product",
        entity_id: id,
        title: existing.title,
        fields: unchanged.fields,
      });
    }
    const { error } = await supabaseAdmin.from("store_products").delete().eq("id", id).eq("store_id", ctx.storeId);
    if (error) throw new Error(error.message);
    return { status: "applied", result: { deleted: id } };
  },

  /** Add a category, or rename one (its products follow). A name that already exists is success. */
  "category.save": async (ctx, payload) => {
    if (!canWriteCatalog(ctx.staffRole, ctx.staffPermissions)) return rejectWithIssue(ctx.opId, "category.save", "pos_role_denied", "Only the owner or a manager can change categories.");
    const parsed = categorySavePayload.safeParse(payload);
    if (!parsed.success) return rejectWithIssue(ctx.opId, "category.save", "invalid_payload", parsed.error.issues[0]?.message ?? "Invalid category.");
    const { name, rename_from } = parsed.data;
    const names = (await categoryList(ctx.storeId)).categories.map((c) => c.name);
    if (names.some((n) => same(n, name) && n !== rename_from)) return { status: "applied", result: { already_exists: true } };
    let next: string[];
    if (rename_from) {
      if (!names.includes(rename_from)) return rejectWithIssue(ctx.opId, "category.save", "category_not_found", "The category was deleted before this rename arrived.", { name: rename_from });
      if (rename_from !== name) {
        const { error: renameErr } = await supabaseAdmin.from("store_products").update({ category: name }).eq("store_id", ctx.storeId).eq("category", rename_from);
        if (renameErr) throw new Error(renameErr.message);
      }
      next = names.map((n) => (n === rename_from ? name : n));
    } else {
      next = [...names, name];
    }
    const { error } = await saveMenu(ctx.storeId, next);
    if (error) throw new Error(error.message);
    return { status: "applied", result: { name } };
  },

  /** Products in a removed category become uncategorised (as online). A category already gone is success. */
  "category.delete": async (ctx, payload) => {
    if (!canWriteCatalog(ctx.staffRole, ctx.staffPermissions)) return rejectWithIssue(ctx.opId, "category.delete", "pos_role_denied", "Only the owner or a manager can change categories.");
    const parsed = categoryDeletePayload.safeParse(payload);
    if (!parsed.success) return rejectWithIssue(ctx.opId, "category.delete", "invalid_payload", parsed.error.issues[0]?.message ?? "Invalid category.");
    const names = (await categoryList(ctx.storeId)).categories.map((c) => c.name);
    if (!names.includes(parsed.data.name)) return { status: "applied", result: { already_gone: true } };
    const { error: clearErr } = await supabaseAdmin.from("store_products").update({ category: "" }).eq("store_id", ctx.storeId).eq("category", parsed.data.name);
    if (clearErr) throw new Error(clearErr.message);
    const { error } = await saveMenu(ctx.storeId, names.filter((n) => n !== parsed.data.name));
    if (error) throw new Error(error.message);
    return { status: "applied", result: { deleted: parsed.data.name } };
  },

  /** Stock moves by a DIFFERENCE, dated when it happened (pos_stock_adjust_offline). Counts ("set to 12") do not exist. */
  "stock.adjust": async (ctx, payload) => {
    if (!canWriteCatalog(ctx.staffRole, ctx.staffPermissions, "stock_adjust")) return rejectWithIssue(ctx.opId, "stock.adjust", "pos_role_denied", "Only the owner or a staff member allowed to adjust stock can do this.");
    const parsed = stockAdjustPayload.safeParse(payload);
    if (!parsed.success) return rejectWithIssue(ctx.opId, "stock.adjust", "invalid_payload", parsed.error.issues[0]?.message ?? "Invalid adjustment.");
    const b = parsed.data;
    const productId = await resolveAlias(ctx.storeId, "product", b.product_id);
    const ctxJson = {
      reason: b.direction === "in" ? "adjustment_in" : "adjustment_out",
      sub_reason: b.sub_reason,
      note: b.note ?? null,
      staff: ctx.staffId,
      actor: ctx.actorUserId,
      source: "adjustment",
      unit_cost: b.direction === "in" ? (b.unit_cost ?? null) : null,
      expiry: b.direction === "in" ? (b.expiry_date ?? null) : null,
    };
    const { data, error } = await supabaseAdmin.rpc("pos_stock_adjust_offline", {
      p_store: ctx.storeId,
      p_op: ctx.opId,
      p_product: productId,
      p_delta: b.direction === "in" ? b.qty : -b.qty,
      p_ctx: ctxJson,
      p_at: ctx.occurredAt,
    });
    if (error || !data) {
      return rpcErrorOutcome(error, parsePosDbError(error?.message), (k) => rejectWithIssue(ctx.opId, "stock.adjust", k.code, k.message, { entity_id: productId }));
    }
    const mv = data as { duplicate: boolean; id?: string; qty_before?: number; qty_after?: number };
    if (!mv.duplicate && b.direction === "out") await notifyLowStock(ctx.storeId, [{ productId, before: Number(mv.qty_before ?? 0) }]);
    return adjustOutcome(mv);
  },
};
