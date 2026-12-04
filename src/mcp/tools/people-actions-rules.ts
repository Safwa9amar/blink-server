// Pure decision logic of the people write tools (no I/O): what a dry-run reports
// and when an action is refused. Unit-tested in lib/mcp-people-actions.test.ts.
import { createHash } from "node:crypto";
import type { SupportConversationRow } from "../../db";
import { applyAgentDocumentDecision, type AgentDocumentKey, type ShopReviewStatus } from "../../lib/agent-review";
import type { SmsPlan } from "../../lib/notification-sms";
import { planDocumentReview, planVerificationRequest } from "../../lib/rider-review";
import type { RiderDocumentKey } from "../../lib/rider-verification";
import type { RiderVerificationRow } from "../../routes/riders/verification-shared";

const fail = (m: string): never => {
  throw new Error(m);
};

export const NOTE_MAX = 200;

/** Opaque short hash of a stored file path: binds a confirm to one file without showing the path. */
export const fileRef = (path: string) => createHash("sha256").update(path).digest("hex").slice(0, 16);

// ---------- rider documents ----------

export interface RiderReviewArgs {
  document: RiderDocumentKey;
  status: "verified" | "rejected";
  note?: string;
  expected_uploaded_at?: string;
}

export function previewRiderDocumentReview(current: RiderVerificationRow, a: RiderReviewArgs, reviewerId: string, nowIso: string) {
  const doc = current.documents[a.document];
  if (!doc) return fail(`The rider has not uploaded ${a.document}`);
  if (a.expected_uploaded_at && a.expected_uploaded_at !== doc.uploaded_at) {
    return fail("The rider replaced this document since you looked; re-read it and review again");
  }
  const note = a.note?.trim() ?? "";
  if (a.status === "rejected" && !note) return fail("A rejection needs a note (it is shown to the rider)");
  const plan = planDocumentReview(current, { document: a.document, status: a.status, note, path: doc.path }, { id: reviewerId, at: nowIso });
  if (!plan.ok) return fail(plan.error === "stale" ? "The document changed, retry" : `The rider has not uploaded ${a.document}`);
  if (plan.unchanged) return fail(`${a.document} is already ${a.status}${a.status === "rejected" ? " with that note" : ""}; nothing to do`);
  const side_effects = [
    plan.notice === "approved"
      ? "notifies the rider: verified, can go online"
      : plan.notice === "document_rejected"
        ? "notifies the rider (push + in-app) that the document was rejected, with your note"
        : "notifies the rider that the document was verified",
  ];
  if (plan.losesApproval && current.verification_status === "approved") {
    side_effects.push("the rider is taken offline, their open requests and booked jobs are released");
  } else if (plan.losesApproval) {
    side_effects.push("the rider stays not approved");
  }
  return {
    current: { document: a.document, status: doc.status, note: doc.note ?? null, uploaded_at: doc.uploaded_at, file_ref: fileRef(doc.path), verification_status: current.verification_status },
    would: { document: a.document, status: a.status, note: a.status === "rejected" ? note : null, verification_status: plan.next.verification_status },
    side_effects,
  };
}

export function previewRiderVerificationRequest(current: RiderVerificationRow, keys: RiderDocumentKey[], note: string, reviewerId: string, nowIso: string) {
  const plan = planVerificationRequest(current, keys, note, reviewerId, nowIso);
  if (!plan.ok) return fail("A requested document is not required for this vehicle type");
  if (!plan.invalidated.length) return fail("None of those documents were uploaded, so there is nothing to invalidate");
  const side_effects = ["notifies the rider (push + in-app) to re-upload, with your note"];
  if (plan.losesApproval) side_effects.push("the rider is taken offline, their open requests and booked jobs are released");
  return {
    current: { verification_status: current.verification_status },
    would: { verification_status: plan.status, documents_marked_rejected: plan.invalidated, documents_never_uploaded: plan.missing },
    side_effects,
  };
}

// ---------- agents ----------

export interface AgentReviewArgs {
  document: AgentDocumentKey;
  status: "verified" | "rejected";
  reason?: string;
}

export function previewAgentDocumentReview(documents: Record<string, any> | null, a: AgentReviewArgs) {
  const reason = a.reason?.trim() ?? "";
  if (a.status === "rejected" && !reason) return fail("A rejection needs a reason (it is shown to the agent)");
  const applied = applyAgentDocumentDecision(documents, a.document, a.status, reason);
  if (!applied.ok) return fail(`The agent has not uploaded ${a.document}`);
  const cur = documents?.[a.document] ?? {};
  if (cur.status === a.status && (cur.reason ?? "") === (a.status === "rejected" ? reason : "")) {
    return fail(`${a.document} is already ${a.status}; nothing to do`);
  }
  return {
    current: { document: a.document, status: cur.status ?? null, reason: cur.reason ?? null },
    would: { document: a.document, status: a.status, reason: a.status === "rejected" ? reason : null },
    side_effects: a.status === "rejected" ? ["notifies the agent (push + in-app) to re-upload, with your reason"] : ["no notification on a verification"],
  };
}

export function previewAgentShopReview(shop: { shop_name: string; review_status: string; status: string }, to: ShopReviewStatus) {
  if (shop.review_status === to) return fail(`The shop is already ${to}; nothing to do`);
  return {
    current: { shop_name: shop.shop_name, review_status: shop.review_status, status: shop.status },
    would: { review_status: to },
    side_effects:
      to === "active"
        ? ["notifies the agent: shop verified, riders can find it"]
        : ["notifies the agent: shop not approved, check details and documents"],
  };
}

// ---------- support desk ----------

type Conv = Pick<SupportConversationRow, "status"> & { assigned_agent_id?: string | null; user_role?: string | null };
const convOf = (c: unknown) => c as Conv;

export function checkAssign(conv: unknown, staffId: string) {
  const c = convOf(conv);
  if (c.status === "resolved") return fail("The conversation is resolved; it reopens only when the user writes again");
  if (c.status === "assigned" && c.assigned_agent_id === staffId) return fail("It is already assigned to you");
  return {
    current: { status: c.status, assigned_agent_id: c.assigned_agent_id ?? null },
    would: { status: "assigned", assigned_agent_id: staffId, unread_for_staff: 0 },
    side_effects: [
      "adds a 'joined' event line to the thread (the user sees a support agent joined)",
      ...(c.status === "assigned" ? ["takes the thread over from the current assignee"] : []),
      ...(c.status === "bot" ? ["the bot stops answering this thread"] : []),
    ],
  };
}

export function checkResolve(conv: unknown) {
  const c = convOf(conv);
  if (c.status === "resolved") return fail("The conversation is already resolved");
  return {
    current: { status: c.status },
    would: { status: "resolved" },
    side_effects: ["adds a 'resolved' event line to the thread", "the user can reopen it by writing again"],
  };
}

export const REPLY_MAX = 2000;

export function checkReply(conv: unknown, staffId: string, text: string) {
  const c = convOf(conv);
  if (c.status === "resolved") return fail("The conversation is resolved; a reply would not reach a human-handled thread. Ask the user to write again");
  if (c.status === "bot") return fail("The bot is still handling this thread; assign it to yourself first (assign_support_conversation)");
  const body = text.trim();
  if (!body) return fail("The reply is empty");
  if (body.length > REPLY_MAX) return fail(`The reply is too long (${body.length}/${REPLY_MAX})`);
  return {
    current: { status: c.status, assigned_agent_id: c.assigned_agent_id ?? null },
    would: { message: { sender: "agent", sender_id: staffId, body } },
    side_effects: [
      "posts the message in the thread as you (sender agent)",
      "push notification to the user: 'Support replied' with the first 120 characters",
      ...(c.status === "assigned" && c.assigned_agent_id && c.assigned_agent_id !== staffId ? ["the thread is assigned to another staff member"] : []),
    ],
  };
}

// ---------- account deletion ----------

export function checkCancelDeletion(req: { status: string; scope: string; role: string }, restoredStores: number) {
  if (req.status !== "pending") return fail(`The request is already ${req.status}; only a pending request can be cancelled`);
  return {
    current: { status: req.status, scope: req.scope, role: req.role },
    would: { status: "cancelled", stores_reactivated: req.role === "merchant" ? restoredStores : 0 },
    side_effects: [
      "the user keeps their account (nothing is wiped)",
      ...(req.role === "merchant" ? [`${restoredStores} store(s) hidden when the request was filed come back (stores staff deactivated stay down)`] : []),
      "no notification is sent to the user",
    ],
  };
}

// ---------- SMS ----------

export const SMS_REPLAY_WINDOW_MS = 24 * 60 * 60 * 1000;

/** Refuse a second send of the same notification: `prior` is the newest applied send found in the audit log. */
export function checkSmsReplay(prior: { created_at: string; staff_name: string | null } | null) {
  if (prior) {
    return fail(
      `This notification was already texted at ${prior.created_at} by ${prior.staff_name ?? "another staff member"} (within the last 24h). Not sending again.`
    );
  }
}

export function checkSmsSend(plan: SmsPlan) {
  if (!plan.configured) return fail("The SMS gateway is not configured on the server");
  if (plan.phones === 0) return fail("No recipient has a usable phone number");
  if (plan.over_limit) return fail(`SMS is limited to ${plan.max} numbers per send; this audience has ${plan.phones}`);
  return {
    would: {
      text: plan.text,
      recipients: plan.recipients,
      numbers_texted: plan.phones,
      recipients_without_phone: plan.no_phone,
      sms_parts_per_number: plan.segments,
      total_sms: plan.phones * plan.segments,
    },
    side_effects: [`texts ${plan.phones} phone number(s) through the SMS gateway; cannot be recalled`, "does not create or change the in-app notification"],
  };
}
