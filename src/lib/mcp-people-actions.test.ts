import assert from "node:assert/strict";
import { test } from "node:test";
import { toolsForRole, type StaffRole } from "../mcp/registry";
import { ALL_TOOLS, READ_TOOLS } from "../mcp/tools";
import { PEOPLE_ACTION_TOOLS } from "../mcp/tools/people-actions";
import {
  checkAssign, checkCancelDeletion, checkReply, checkResolve, checkSmsReplay, checkSmsSend, fileRef,
  previewAgentDocumentReview, previewAgentShopReview, previewRiderDocumentReview, previewRiderVerificationRequest,
} from "../mcp/tools/people-actions-rules";
import { applyAgentDocumentDecision } from "./agent-review";
import { noticeCopy, planDocumentReview, planVerificationRequest, verificationRequestCopy } from "./rider-review";
import type { SmsPlan } from "./notification-sms";

const NOW = "2026-12-04T10:00:00.000Z";
const rider = (over: Record<string, any> = {}) => ({
  vehicle_type: "bicycle" as string | null,
  verification_status: "pending" as any,
  documents: {
    id_front: { path: "u/id_front.jpg", status: "pending", note: null, uploaded_at: "2026-12-01T00:00:00Z" },
    id_back: { path: "u/id_back.jpg", status: "verified", note: null, uploaded_at: "2026-12-01T00:00:00Z" },
  } as any,
  ...over,
});

test("people tools: wiring, roles, shapes", () => {
  const writes = PEOPLE_ACTION_TOOLS.filter((t) => t.write);
  assert.equal(writes.length, 9);
  assert.equal(PEOPLE_ACTION_TOOLS.length - writes.length, 1);
  for (const t of PEOPLE_ACTION_TOOLS) {
    assert.ok(ALL_TOOLS.includes(t));
    assert.ok(t.roles?.length, `${t.name} needs explicit roles`);
    if (t.write) {
      assert.ok(t.description.length <= 300, `${t.name} ${t.description.length}`);
      assert.ok(t.description.length - " Dry-run unless confirm=true.".length <= 270, `${t.name} base description`);
      assert.ok("reason" in t.input && "confirm" in t.input);
      assert.ok(!READ_TOOLS.includes(t));
    } else {
      assert.ok(t.description.length <= 300);
    }
  }
  const byName = (n: string) => PEOPLE_ACTION_TOOLS.find((t) => t.name === n)!;
  for (const n of ["review_rider_document", "request_rider_verification", "review_agent_document", "review_agent_shop", "cancel_account_deletion", "send_notification_sms"]) {
    assert.equal(byName(n).write?.destructive, true, n);
  }
  assert.deepEqual(byName("send_notification_sms").roles, ["ops_admin"]);
  assert.deepEqual(toolsForRole(PEOPLE_ACTION_TOOLS, "support_admin").map((t) => t.name).sort(),
    ["assign_support_conversation", "cancel_account_deletion", "list_email_threads", "reply_support_conversation", "resolve_support_conversation"]);
  assert.deepEqual(toolsForRole(PEOPLE_ACTION_TOOLS, "finance_admin"), []);
  const hr = (["hr_admin"] as StaffRole[]).flatMap((r) => toolsForRole(PEOPLE_ACTION_TOOLS, r).map((t) => t.name)).sort();
  assert.deepEqual(hr, ["cancel_account_deletion", "request_rider_verification", "review_agent_document", "review_agent_shop", "review_rider_document"]);
  assert.ok(toolsForRole(READ_TOOLS, "hr_admin").length < 15);
});

test("rider document review: preview decisions", () => {
  const p: any = previewRiderDocumentReview(rider(), { document: "id_front", status: "verified" }, "s1", NOW);
  assert.equal(p.would.verification_status, "approved");
  assert.equal(p.current.status, "pending");
  assert.ok(p.side_effects[0].includes("verified"));
  assert.ok(!JSON.stringify(p).includes("id_front.jpg")); // no file paths

  assert.throws(() => previewRiderDocumentReview(rider(), { document: "id_front", status: "rejected" }, "s1", NOW), /needs a note/);
  assert.throws(() => previewRiderDocumentReview(rider(), { document: "license_front", status: "verified" }, "s1", NOW), /not uploaded/);
  assert.throws(() => previewRiderDocumentReview(rider(), { document: "id_front", status: "verified", expected_uploaded_at: "2026-12-02T00:00:00Z" }, "s1", NOW), /replaced/);
  assert.throws(() => previewRiderDocumentReview(rider(), { document: "id_back", status: "verified" }, "s1", NOW), /already verified/);

  const r: any = previewRiderDocumentReview(rider({ verification_status: "approved", documents: { ...rider().documents, id_front: { ...rider().documents.id_front, status: "verified" } } }), { document: "id_front", status: "rejected", note: "blurry" }, "s1", NOW);
  assert.equal(r.would.verification_status, "rejected");
  assert.ok(r.side_effects.some((s: string) => s.includes("offline")));
});

test("rider review plan is the route's pure core", () => {
  const plan: any = planDocumentReview(rider(), { document: "id_front", status: "verified", path: "u/id_front.jpg" }, { id: "s", at: NOW });
  assert.equal(plan.ok, true);
  assert.equal(plan.next.verification_status, "approved");
  assert.equal(plan.notice, "approved");
  assert.equal(plan.losesApproval, false);
  const stale: any = planDocumentReview(rider(), { document: "id_front", status: "verified", path: "other" }, { id: "s", at: NOW });
  assert.deepEqual(stale, { ok: false, error: "stale" });
  assert.equal(noticeCopy("approved", "id_front", null).title, "You're verified");
  assert.ok(noticeCopy("document_rejected", "id_front", "blurry", true).description.includes("offline"));
  assert.ok(verificationRequestCopy(["id_front", "id_back"], "redo", false).description.includes("and"));
});

test("rider verification request: preview", () => {
  const p: any = previewRiderVerificationRequest(rider({ verification_status: "approved" }), ["id_front"], "redo", "s1", NOW);
  assert.deepEqual(p.would.documents_marked_rejected, ["id_front"]);
  assert.ok(p.side_effects.some((s: string) => s.includes("offline")));
  assert.throws(() => previewRiderVerificationRequest(rider(), ["license_front"], "x", "s1", NOW), /not required/); // bicycle
  assert.throws(() => previewRiderVerificationRequest(rider({ vehicle_type: "motorcycle" }), ["license_front"], "x", "s1", NOW), /nothing to invalidate/);
  assert.equal((planVerificationRequest(rider({ vehicle_type: "motorcycle" }), ["license_front"], "x", "s", NOW) as any).missing[0], "license_front");
});

test("agent document + shop preview", () => {
  const docs = { commercial_register_front: { url: "x", status: "pending", reason: null } };
  const p: any = previewAgentDocumentReview(docs, { document: "commercial_register_front", status: "verified" });
  assert.equal(p.would.status, "verified");
  assert.ok(!JSON.stringify(p).includes('"url"'));
  assert.throws(() => previewAgentDocumentReview(docs, { document: "commercial_register_front", status: "rejected" }), /needs a reason/);
  assert.throws(() => previewAgentDocumentReview(docs, { document: "commercial_register_back", status: "verified" }), /not uploaded/);
  assert.throws(() => previewAgentDocumentReview({ commercial_register_front: { url: "x", status: "verified" } }, { document: "commercial_register_front", status: "verified" }), /already/);
  const applied: any = applyAgentDocumentDecision(docs, "commercial_register_front", "rejected", "blurry");
  assert.equal(applied.documents.commercial_register_front.reason, "blurry");
  assert.equal((applyAgentDocumentDecision(docs, "commercial_register_front", "verified", "ignored") as any).documents.commercial_register_front.reason, null);

  const s: any = previewAgentShopReview({ shop_name: "S", review_status: "under_review", status: "active" }, "active");
  assert.equal(s.would.review_status, "active");
  assert.throws(() => previewAgentShopReview({ shop_name: "S", review_status: "active", status: "active" }, "active"), /already/);
});

test("support desk checks", () => {
  assert.throws(() => checkAssign({ status: "resolved" }, "me"), /resolved/);
  assert.throws(() => checkAssign({ status: "assigned", assigned_agent_id: "me" }, "me"), /already assigned to you/);
  assert.equal((checkAssign({ status: "waiting" }, "me") as any).would.assigned_agent_id, "me");
  assert.ok((checkAssign({ status: "assigned", assigned_agent_id: "other" }, "me") as any).side_effects.some((s: string) => s.includes("takes the thread")));
  assert.throws(() => checkResolve({ status: "resolved" }), /already resolved/);
  assert.equal((checkResolve({ status: "assigned" }) as any).would.status, "resolved");
  assert.throws(() => checkReply({ status: "resolved" }, "me", "hi"), /resolved/);
  assert.throws(() => checkReply({ status: "bot" }, "me", "hi"), /assign it to yourself/);
  assert.throws(() => checkReply({ status: "waiting" }, "me", "   "), /empty/);
  assert.throws(() => checkReply({ status: "waiting" }, "me", "x".repeat(2001)), /too long/);
  const r: any = checkReply({ status: "assigned", assigned_agent_id: "other" }, "me", " hello ");
  assert.equal(r.would.message.sender, "agent");
  assert.equal(r.would.message.sender_id, "me");
  assert.equal(r.would.message.body, "hello");
});

test("account deletion cancel + sms checks", () => {
  assert.throws(() => checkCancelDeletion({ status: "completed", scope: "account", role: "customer" }, 0), /already completed/);
  const c: any = checkCancelDeletion({ status: "pending", scope: "account", role: "merchant" }, 2);
  assert.equal(c.would.stores_reactivated, 2);
  assert.equal((checkCancelDeletion({ status: "pending", scope: "role", role: "rider" }, 5) as any).would.stores_reactivated, 0);

  const plan: SmsPlan = { text: "Blink: Hi", recipients: 120, phones: 100, no_phone: 20, segments: 2, max: 500, over_limit: false, configured: true };
  const ok: any = checkSmsSend(plan);
  assert.equal(ok.would.text, "Blink: Hi");
  assert.equal(ok.would.numbers_texted, 100);
  assert.equal(ok.would.total_sms, 200);
  assert.throws(() => checkSmsSend({ ...plan, configured: false }), /not configured/);
  assert.throws(() => checkSmsSend({ ...plan, phones: 0 }), /usable phone/);
  assert.throws(() => checkSmsSend({ ...plan, over_limit: true, phones: 900 }), /limited to 500/);
});

test("sms replay guard: refuses with when/who, passes with no prior send", () => {
  assert.doesNotThrow(() => checkSmsReplay(null));
  assert.throws(() => checkSmsReplay({ created_at: "2026-12-04T10:00:00Z", staff_name: "Sara" }), /already texted at 2026-12-04T10:00:00Z by Sara/);
});

test("rider document review preview binds a file ref, never the path", () => {
  const p: any = previewRiderDocumentReview(rider(), { document: "id_front", status: "verified" }, "s1", NOW);
  assert.equal(p.current.file_ref, fileRef(rider().documents.id_front!.path));
  assert.notEqual(fileRef("a.jpg"), fileRef("b.jpg"));
  assert.ok(!JSON.stringify(p).includes(rider().documents.id_front!.path));
});

test("review tools that throw on a repeat are not idempotent", () => {
  for (const n of ["review_rider_document", "review_agent_document", "review_agent_shop"]) {
    assert.equal(PEOPLE_ACTION_TOOLS.find((t) => t.name === n)!.write!.idempotent, false, n);
  }
});
