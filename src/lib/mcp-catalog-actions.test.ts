import assert from "node:assert/strict";
import { test } from "node:test";
import { z } from "zod";
import { toolsForRole, type StaffRole } from "../mcp/registry";
import { ALL_TOOLS, READ_TOOLS } from "../mcp/tools";
import {
  CATALOG_ACTION_TOOLS,
  catalogNoteError,
  catalogReviewBody,
  countStoreCustomers,
  storeDecisionBody,
  storeDecisionMismatch,
} from "../mcp/tools/catalog-actions";
import { couponRevokeBlocker, promotionTransition } from "./staff-promotion-actions";
import { resolveStaffProductReview } from "./product-review";
import { resolveStaffPackReview } from "./pack-review";
import { resolveStaffStoreReview } from "./store-review";

const names = (role: StaffRole) => toolsForRole(CATALOG_ACTION_TOOLS, role).map((t) => t.name).sort();
const WRITES = ["review_catalog_item", "review_store", "review_store_document", "delete_pack", "promote_product_to_library", "set_promotion_state", "revoke_coupon"];

test("catalog action tools: registered, unique, short descriptions", () => {
  for (const t of CATALOG_ACTION_TOOLS) {
    assert.ok(ALL_TOOLS.includes(t), t.name);
    assert.ok(t.description.length <= 300, `${t.name} ${t.description.length}`);
    if (t.write) assert.ok(t.description.length <= 300 && t.roles, t.name);
  }
  assert.equal(new Set(ALL_TOOLS.map((t) => t.name)).size, ALL_TOOLS.length);
  assert.deepEqual(
    CATALOG_ACTION_TOOLS.filter((t) => t.write).map((t) => t.name).sort(),
    [...WRITES].sort()
  );
  for (const t of CATALOG_ACTION_TOOLS.filter((t) => !t.write)) assert.ok(READ_TOOLS.includes(t));
  for (const t of CATALOG_ACTION_TOOLS.filter((t) => t.write)) assert.ok(!READ_TOOLS.includes(t));
});

test("catalog action tools: role gating", () => {
  // Store review mirrors the route: ops_admin + hr_admin.
  assert.deepEqual(names("hr_admin").sort(), ["review_store", "review_store_document"]);
  assert.equal(names("support_admin").length, 0);
  assert.equal(names("finance_admin").length, 0);
  assert.ok(names("commerce_admin").includes("review_catalog_item"));
  assert.ok(!names("commerce_admin").includes("review_store"));
  assert.deepEqual(names("ops_admin").filter((n) => WRITES.includes(n)), ["review_store", "review_store_document"]);
  assert.equal(names("super_admin").length, CATALOG_ACTION_TOOLS.length);
});

test("destructive flags on rejections, takedowns, deletes and revokes", () => {
  const by = (n: string) => CATALOG_ACTION_TOOLS.find((t) => t.name === n)!;
  for (const n of ["review_catalog_item", "review_store", "review_store_document", "delete_pack", "set_promotion_state", "revoke_coupon"]) {
    assert.equal(by(n).write?.destructive, true, n);
  }
  assert.equal(by("promote_product_to_library").write?.destructive, false);
});

test("write inputs: reason + confirm added, ids validated", () => {
  const shape = (n: string) => z.object(CATALOG_ACTION_TOOLS.find((t) => t.name === n)!.input as z.ZodRawShape);
  assert.ok(!shape("review_catalog_item").safeParse({ kind: "product", id: "x", decision: "approve", reason: "ok" }).success);
  assert.ok(!shape("review_catalog_item").safeParse({ kind: "brand", id: "00000000-0000-0000-0000-000000000000", decision: "approve", reason: "ok" }).success);
  assert.ok(shape("review_catalog_item").safeParse({ kind: "pack", id: "00000000-0000-0000-0000-000000000000", decision: "reject", note: "n", reason: "ticket 1" }).success);
  assert.ok(!shape("review_store_document").safeParse({ store_id: "00000000-0000-0000-0000-000000000000", document: "passport", verdict: "verified", reason: "ok" }).success);
  assert.ok(!shape("revoke_coupon").safeParse({ coupon_id: "00000000-0000-0000-0000-000000000000", note: "x", reason: "ok" }).success);
});

test("catalogReviewBody maps kind + decision to the route body", () => {
  assert.deepEqual(catalogReviewBody("product", "approve"), { review_status: "approved", note: undefined });
  assert.deepEqual(catalogReviewBody("product", "reject", " blurry "), { review_status: "rejected", note: "blurry" });
  assert.deepEqual(catalogReviewBody("price_suggestion", "approve"), { suggestion_status: "accepted", note: undefined });
  assert.deepEqual(catalogReviewBody("pack", "reject", "n"), { status: "inactive", note: "n" });
  assert.equal(catalogNoteError("reject", "  "), "A note is required to reject (it is shown to the merchant)");
  assert.equal(catalogNoteError("approve"), null);
  assert.equal(catalogNoteError("reject", "x"), null);
});

test("decision bodies run through the same pure rules as the routes", () => {
  const product = { price: 100, blink_price: 100, review_status: "pending" as const, suggested_price: 120, suggestion_status: "pending" as const, review_note: null };
  const ok = resolveStaffProductReview(product, catalogReviewBody("product", "approve"));
  assert.ok(ok.ok && ok.decisions.includes("product_approved"));
  const noNote = resolveStaffProductReview(product, catalogReviewBody("product", "reject"));
  assert.ok(!noNote.ok && noNote.code === "note_required");
  const price = resolveStaffProductReview(product, catalogReviewBody("price_suggestion", "approve"));
  assert.ok(price.ok && price.columns.price === 120);
  const done = resolveStaffProductReview({ ...product, review_status: "approved" }, catalogReviewBody("product", "approve"));
  assert.ok(done.ok && Object.keys(done.columns).length === 0);
  const notPending = resolveStaffProductReview({ ...product, suggestion_status: "accepted" }, catalogReviewBody("price_suggestion", "reject", "n"));
  assert.ok(!notPending.ok && notPending.code === "not_pending");

  const pack = resolveStaffPackReview({ status: "under_review" }, catalogReviewBody("pack", "approve") as any);
  assert.ok(pack.ok && pack.columns.status === "active");
  const archived = resolveStaffPackReview({ status: "archived" }, catalogReviewBody("pack", "approve") as any);
  assert.ok(!archived.ok && archived.code === "invalid_state");
});

test("store decisions: verbs match the status, note required, owner leaving", () => {
  assert.deepEqual(storeDecisionBody("approve", "x"), { status: "active", note: "x" });
  assert.deepEqual(storeDecisionBody("reject", " bad docs "), { status: "inactive", note: "bad docs" });
  assert.match(storeDecisionMismatch("active", "reject")!, /deactivate/);
  assert.match(storeDecisionMismatch("under_review", "deactivate")!, /reject/);
  assert.equal(storeDecisionMismatch("under_review", "reject"), null);
  assert.equal(storeDecisionMismatch("active", "deactivate"), null);

  const store = { status: "under_review" as const, review_note: null, updated_at: "2026-12-01T00:00:00Z", documents: {}, document_review: {} };
  const rev = { id: "u", now: new Date() };
  const noNote = resolveStaffStoreReview(store, storeDecisionBody("reject"), { leaving: false }, rev);
  assert.ok(!noNote.ok && noNote.code === "note_required");
  const leaving = resolveStaffStoreReview(store, storeDecisionBody("approve"), { leaving: true }, rev);
  assert.ok(!leaving.ok && leaving.code === "owner_leaving");
  const approved = resolveStaffStoreReview(store, storeDecisionBody("approve"), { leaving: false }, rev);
  assert.ok(approved.ok && approved.columns?.status === "active");
});

test("promotionTransition", () => {
  const live = { is_active: true, archived_at: null };
  const paused = { is_active: false, archived_at: null };
  const archived = { is_active: false, archived_at: "2026-11-01T00:00:00Z" };
  const now = new Date("2026-12-04T10:00:00Z");
  assert.deepEqual((promotionTransition(live, "pause", now) as any).columns, { is_active: false });
  assert.equal((promotionTransition(paused, "pause") as any).noop, true);
  assert.equal((promotionTransition(paused, "resume") as any).columns.is_active, true);
  assert.equal(promotionTransition(archived, "resume").ok, false);
  assert.equal((promotionTransition(live, "archive", now) as any).columns.archived_at, "2026-12-04T10:00:00.000Z");
  assert.equal((promotionTransition(archived, "archive") as any).noop, true);
  assert.equal((promotionTransition(archived, "unarchive") as any).columns.archived_at, null);
  assert.equal((promotionTransition(live, "unarchive") as any).noop, true);
});

test("couponRevokeBlocker", () => {
  assert.deepEqual(couponRevokeBlocker({ used_at: null, revoked_at: null }), { ok: true, noop: false });
  assert.deepEqual(couponRevokeBlocker({ used_at: null, revoked_at: "2026-12-01T00:00:00Z" }), { ok: true, noop: true });
  assert.equal(couponRevokeBlocker({ used_at: "2026-12-01T00:00:00Z", revoked_at: null }).ok, false);
});

test("countStoreCustomers counts by status and flags phone-only entries", () => {
  const c = countStoreCustomers([
    { status: "member", user_id: "a" },
    { status: "member", user_id: null },
    { status: "pending", user_id: "b" },
    { status: "blocked", user_id: "c" },
    { status: "declined", user_id: "d" },
  ]);
  assert.deepEqual(c, { member: 2, pending: 1, declined: 1, blocked: 1, unclaimed_phone: 1 });
});
