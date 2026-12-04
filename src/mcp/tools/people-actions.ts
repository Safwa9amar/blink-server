// Riders, agents, support desk & account write actions (+ the email inbox read).
// Every write reuses the code the staff routes run (src/lib/rider-review.ts,
// agent-review.ts, support-chat.ts, account-deletion.ts, notification-sms.ts);
// the dry-run decisions are pure (./people-actions-rules.ts). Roles mirror the
// dashboard's access map (ops_admin + hr_admin for riders/agents, support_admin
// for the desk, ops_admin for SMS). Never touches staff roles, PINs or tokens.
import { z } from "zod";
import { cancelDeletionRequest, storesRestoredByCancel } from "../../lib/account-deletion";
import { AGENT_DOCUMENT_KEYS, reviewAgentDocument, reviewAgentShop } from "../../lib/agent-review";
import { planSmsNotification, SmsError, smsNotification } from "../../lib/notification-sms";
import { requestRiderVerification, reviewRiderDocument } from "../../lib/rider-review";
import { RIDER_DOCUMENT_KEYS } from "../../lib/rider-verification";
import { redactAiText } from "../../lib/mcp-platform-admin";
import { SMS_LANGS } from "../../lib/sms-text";
import { supabaseAdmin } from "../../lib/supabase";
import { assignConversation, postStaffReply, resolveConversation } from "../../lib/support-chat";
import { getConversation } from "../../routes/support-chat/shared";
import { loadRiderVerification, RiderDataUnavailableError } from "../../routes/riders/verification-shared";
import { defineTool, defineWriteTool, type ToolDef } from "../registry";
import { limitField, listResult, must, offsetField, page, uuidField } from "./_shared";
import {
  checkAssign,
  checkCancelDeletion,
  checkReply,
  checkResolve,
  checkSmsReplay,
  checkSmsSend,
  fileRef,
  SMS_REPLAY_WINDOW_MS,
  NOTE_MAX,
  previewAgentDocumentReview,
  previewAgentShopReview,
  previewRiderDocumentReview,
  previewRiderVerificationRequest,
  REPLY_MAX,
} from "./people-actions-rules";

const PEOPLE = ["ops_admin", "hr_admin"] as const;
const DESK = ["support_admin"] as const;
const UNAVAILABLE = "Service unavailable, please retry";

const fullName = (u?: { first_name: string | null; last_name: string | null } | null) =>
  u ? [u.first_name, u.last_name].filter(Boolean).join(" ") || null : null;

async function nameOf(userId: string) {
  const { data } = must(await supabaseAdmin.from("users").select("first_name, last_name").eq("id", userId).maybeSingle());
  return fullName(data as { first_name: string | null; last_name: string | null } | null);
}

async function loadRider(userId: string) {
  try {
    const row = await loadRiderVerification(userId);
    if (!row) throw new Error("Rider not found (user_id must be the rider's user id)");
    return row;
  } catch (e) {
    if (e instanceof RiderDataUnavailableError) throw new Error(UNAVAILABLE);
    throw e;
  }
}

const outcomeMessage: Record<string, string> = {
  not_found: "Not found",
  stale: "The rider replaced this document since the dry-run; re-read it and review again",
  not_uploaded: "That document is not uploaded",
  not_required: "A requested document is not required for this vehicle type",
  conflict: "The documents changed concurrently, please retry",
  unavailable: UNAVAILABLE,
};

// ───────────────────────── riders ─────────────────────────

export const reviewRiderDocumentTool = defineWriteTool({
  name: "review_rider_document",
  title: "Verify or reject a rider document",
  description:
    "Verify or reject one rider document (same as the dashboard). A rejection needs a note, notifies the rider and, if they were approved, takes them offline and releases their booked jobs. Pass expected_uploaded_at from the dry-run.",
  roles: [...PEOPLE],
  destructive: true,
  idempotent: false,
  input: {
    user_id: uuidField("The rider's user id"),
    document: z.enum(RIDER_DOCUMENT_KEYS),
    status: z.enum(["verified", "rejected"]),
    note: z.string().trim().max(NOTE_MAX).optional().describe("Shown to the rider; required when rejecting"),
    expected_uploaded_at: z.string().max(40).optional().describe("uploaded_at from the dry-run: refuses if the rider replaced the file since"),
  },
  preview: async (a, ctx) => {
    const current = await loadRider(a.user_id);
    return { rider: { user_id: a.user_id, name: await nameOf(a.user_id) }, ...previewRiderDocumentReview(current, a, ctx.user.id, new Date().toISOString()) };
  },
  apply: async (a, ctx, pv) => {
    // Review exactly the file the confirmed preview showed (path hash + uploaded_at), not a re-read.
    const shown = pv.current as { file_ref: string; uploaded_at: string };
    const doc = (await loadRider(a.user_id)).documents[a.document];
    if (!doc || fileRef(doc.path) !== shown.file_ref || doc.uploaded_at !== shown.uploaded_at) throw new Error(outcomeMessage.stale);
    const path = doc.path;
    const res = await reviewRiderDocument(a.user_id, { document: a.document, status: a.status, note: a.note?.trim(), path }, ctx.user.id);
    if (!res.ok) throw new Error(outcomeMessage[res.error] ?? res.error);
    return {
      data: { user_id: a.user_id, document: a.document, status: a.status, verification_status: res.after.verification_status, unchanged: res.unchanged, reason: a.reason },
      rowCount: 1,
    };
  },
});

export const requestRiderVerificationTool = defineWriteTool({
  name: "request_rider_verification",
  title: "Ask a rider to re-upload documents",
  description:
    "Mark uploaded rider documents rejected with a note and ask the rider to re-upload them (same as the dashboard). Notifies the rider; an approved rider goes offline and loses booked jobs until re-approved.",
  roles: [...PEOPLE],
  destructive: true,
  input: {
    user_id: uuidField("The rider's user id"),
    documents: z.array(z.enum(RIDER_DOCUMENT_KEYS)).min(1).refine((d) => new Set(d).size === d.length, "Documents must be unique"),
    note: z.string().trim().min(1).max(NOTE_MAX).describe("Shown to the rider"),
  },
  preview: async (a, ctx) => {
    const current = await loadRider(a.user_id);
    return { rider: { user_id: a.user_id, name: await nameOf(a.user_id) }, ...previewRiderVerificationRequest(current, a.documents, a.note, ctx.user.id, new Date().toISOString()) };
  },
  apply: async (a, ctx) => {
    const current = await loadRider(a.user_id);
    previewRiderVerificationRequest(current, a.documents, a.note, ctx.user.id, new Date().toISOString());
    const res = await requestRiderVerification(a.user_id, a.documents, a.note, ctx.user.id);
    if (!res.ok) throw new Error(outcomeMessage[res.error] ?? res.error);
    return {
      data: { user_id: a.user_id, verification_status: res.verification_status, invalidated: res.invalidated, missing: res.missing, reason: a.reason },
      rowCount: res.invalidated.length,
    };
  },
});

// ───────────────────────── agents ─────────────────────────

async function loadAgentDocs(userId: string) {
  const { data } = must(await supabaseAdmin.from("agent_profiles").select("documents").eq("user_id", userId).maybeSingle());
  if (!data) throw new Error("Agent not found (user_id must be the agent's user id)");
  return ((data as { documents: Record<string, any> | null }).documents ?? {}) as Record<string, any>;
}

export const reviewAgentDocumentTool = defineWriteTool({
  name: "review_agent_document",
  title: "Verify or reject an agent document",
  description:
    "Verify or reject an agent's commercial-register scan (front/back), same as the dashboard. A rejection needs a reason and notifies the agent to re-upload.",
  roles: [...PEOPLE],
  destructive: true,
  idempotent: false,
  input: {
    user_id: uuidField("The agent's user id"),
    document: z.enum(AGENT_DOCUMENT_KEYS),
    status: z.enum(["verified", "rejected"]),
    review_reason: z.string().trim().max(300).optional().describe("Shown to the agent; required when rejecting"),
  },
  preview: async (a) => ({
    agent: { user_id: a.user_id, name: await nameOf(a.user_id) },
    ...previewAgentDocumentReview(await loadAgentDocs(a.user_id), { document: a.document, status: a.status, reason: a.review_reason }),
  }),
  apply: async (a) => {
    previewAgentDocumentReview(await loadAgentDocs(a.user_id), { document: a.document, status: a.status, reason: a.review_reason });
    const res = await reviewAgentDocument(a.user_id, a.document, a.status, a.status === "rejected" ? a.review_reason?.trim() : undefined);
    if (!res.ok) throw new Error(res.message ?? outcomeMessage[res.error] ?? res.error);
    return { data: { user_id: a.user_id, document: a.document, status: a.status, reason: a.reason }, rowCount: 1 };
  },
});

async function loadShop(shopId: string) {
  const { data } = must(await supabaseAdmin.from("agent_shops").select("id, user_id, shop_name, review_status, status").eq("id", shopId).maybeSingle());
  if (!data) throw new Error("Shop not found");
  return data as { id: string; user_id: string; shop_name: string; review_status: string; status: string };
}

export const reviewAgentShopTool = defineWriteTool({
  name: "review_agent_shop",
  title: "Approve or reject an agent shop",
  description:
    "Approve (active) or reject an agent shop, same as the dashboard. Notifies the agent (push + in-app); an approved shop becomes findable by riders.",
  roles: [...PEOPLE],
  destructive: true,
  idempotent: false,
  input: { shop_id: uuidField("Agent shop id (from list_agents)"), decision: z.enum(["approve", "reject"]) },
  preview: async (a) => {
    const shop = await loadShop(a.shop_id);
    return { owner: await nameOf(shop.user_id), ...previewAgentShopReview(shop, a.decision === "approve" ? "active" : "rejected") };
  },
  apply: async (a) => {
    const to = a.decision === "approve" ? "active" : "rejected";
    previewAgentShopReview(await loadShop(a.shop_id), to);
    const shop = await reviewAgentShop(a.shop_id, to);
    if (!shop) throw new Error("Shop not found");
    return { data: { shop_id: shop.id, shop_name: shop.shop_name, review_status: shop.review_status, reason: a.reason }, rowCount: 1 };
  },
});

// ───────────────────────── support desk ─────────────────────────

async function loadConversation(id: string) {
  const conv = await getConversation(id);
  if (!conv) throw new Error("Conversation not found");
  return conv;
}
const staffName = (u: { first_name: string | null; last_name: string | null }) => fullName(u) ?? "Support";

export const assignSupportConversationTool = defineWriteTool({
  name: "assign_support_conversation",
  title: "Take a support conversation",
  description:
    "Claim a support conversation as yourself (status assigned, unread cleared, 'joined' line in the thread). Refused when resolved or already yours. The bot stops answering that thread.",
  roles: [...DESK],
  idempotent: true,
  input: { conversation_id: uuidField("Conversation id") },
  preview: async (a, ctx) => checkAssign(await loadConversation(a.conversation_id), ctx.user.id),
  apply: async (a, ctx) => {
    checkAssign(await loadConversation(a.conversation_id), ctx.user.id);
    const { error } = await assignConversation(a.conversation_id, { id: ctx.user.id, name: staffName(ctx.user) });
    if (error) throw new Error(`Database error: ${error}`);
    return { data: { conversation_id: a.conversation_id, status: "assigned", assigned_agent_id: ctx.user.id, reason: a.reason }, rowCount: 1 };
  },
});

export const resolveSupportConversationTool = defineWriteTool({
  name: "resolve_support_conversation",
  title: "Resolve a support conversation",
  description:
    "Close a support conversation (status resolved, 'resolved' line in the thread), same as the dashboard Resolve. Refused when already resolved. The user can reopen it by writing again.",
  roles: [...DESK],
  input: { conversation_id: uuidField("Conversation id") },
  preview: async (a) => checkResolve(await loadConversation(a.conversation_id)),
  apply: async (a, ctx) => {
    checkResolve(await loadConversation(a.conversation_id));
    const { error } = await resolveConversation(a.conversation_id, ctx.user.id);
    if (error) throw new Error(`Database error: ${error}`);
    return { data: { conversation_id: a.conversation_id, status: "resolved", reason: a.reason }, rowCount: 1 };
  },
});

export const replySupportConversationTool = defineWriteTool({
  name: "reply_support_conversation",
  title: "Reply to a support conversation",
  description:
    "Post a reply in a support thread as you (sender agent, like the dashboard) and push 'Support replied' to the user. Refused when the thread is resolved or still with the bot (assign it first). Max 2000 chars.",
  roles: [...DESK],
  input: { conversation_id: uuidField("Conversation id"), text: z.string().trim().min(1).max(REPLY_MAX).describe("The reply the user will read") },
  preview: async (a, ctx) => checkReply(await loadConversation(a.conversation_id), ctx.user.id, a.text),
  apply: async (a, ctx) => {
    const conv = await loadConversation(a.conversation_id);
    checkReply(conv, ctx.user.id, a.text);
    const message = await postStaffReply(conv, ctx.user.id, a.text.trim());
    if (!message) throw new Error("Failed to send the reply");
    return { data: { conversation_id: a.conversation_id, message_id: (message as { id: string }).id, reason: a.reason }, rowCount: 1 };
  },
});

// ───────────────────────── account deletion ─────────────────────────

async function loadDeletionRequest(id: string) {
  const { data } = must(
    await supabaseAdmin.from("account_deletion_requests").select("id, user_id, role, scope, status").eq("id", id).maybeSingle()
  );
  if (!data) throw new Error("Deletion request not found");
  return data as { id: string; user_id: string; role: string; scope: string; status: string };
}

export const cancelAccountDeletionTool = defineWriteTool({
  name: "cancel_account_deletion",
  title: "Cancel an account deletion request",
  description:
    "Cancel a PENDING deletion request so the user keeps their account (dashboard Cancel). A merchant's stores hidden at filing come back. Completing/wiping an account is not available here (super_admin dashboard only).",
  roles: ["ops_admin", "hr_admin", "support_admin"],
  destructive: true,
  input: { request_id: uuidField("Deletion request id (from list_account_deletion_requests)") },
  preview: async (a) => {
    const req = await loadDeletionRequest(a.request_id);
    const restored = req.role === "merchant" && req.status === "pending" ? await storesRestoredByCancel(req.user_id) : 0;
    return { user: { user_id: req.user_id, name: await nameOf(req.user_id) }, ...checkCancelDeletion(req, restored) };
  },
  apply: async (a, ctx) => {
    checkCancelDeletion(await loadDeletionRequest(a.request_id), 0);
    const res = await cancelDeletionRequest(a.request_id, ctx.user.id);
    if (!res.ok) throw new Error(res.error === "not_pending" ? "The request is no longer pending" : `Database error: ${res.message}`);
    return { data: { request_id: a.request_id, status: "cancelled", user_id: res.user_id, role: res.role, reason: a.reason }, rowCount: 1 };
  },
});

// ───────────────────────── SMS ─────────────────────────

async function smsPlanFor(notificationId: string, lang: (typeof SMS_LANGS)[number]) {
  try {
    return await planSmsNotification(notificationId, lang);
  } catch (e) {
    if (e instanceof SmsError) throw new Error(e.message);
    throw e;
  }
}

/** Replay guard: the audit log (applied writes are audited before the response) shows a successful send in the last 24h. */
async function assertNotRecentlySent(notificationId: string) {
  const since = new Date(Date.now() - SMS_REPLAY_WINDOW_MS).toISOString();
  const { data } = must(
    await supabaseAdmin
      .from("staff_mcp_audit")
      .select("user_id, created_at")
      .eq("tool", "send_notification_sms")
      .eq("ok", true)
      .eq("args->>notification_id", notificationId)
      .eq("args->>confirm", "true")
      .gte("created_at", since)
      .order("created_at", { ascending: false })
      .limit(1)
  );
  const row = (data as unknown as { user_id: string | null; created_at: string }[] | null)?.[0];
  checkSmsReplay(row ? { created_at: row.created_at, staff_name: row.user_id ? await nameOf(row.user_id) : null } : null);
}

export const sendNotificationSmsTool = defineWriteTool({
  name: "send_notification_sms",
  title: "Text a notification's recipients",
  description:
    "Text an existing notification to all its recipients. Dry-run shows the exact text and counts. Cannot be recalled; capped per send. Refused if already texted via this tool in the last 24h.",
  roles: ["ops_admin"],
  destructive: true,
  input: {
    notification_id: uuidField("Notification id (the in-app notification whose recipients get texted)"),
    lang: z.enum(SMS_LANGS).default("en").describe("SMS text language"),
  },
  preview: async (a) => {
    await assertNotRecentlySent(a.notification_id);
    const plan = await smsPlanFor(a.notification_id, a.lang ?? "en");
    return { notification_id: a.notification_id, lang: a.lang ?? "en", ...checkSmsSend(plan) };
  },
  apply: async (a, _ctx, pv) => {
    const lang = a.lang ?? "en";
    const would = pv.would as { numbers_texted: number; text: string };
    try {
      // One recipient lookup: the list is computed inside and must match the confirmed preview.
      const res = await smsNotification(a.notification_id, lang, { phones: would.numbers_texted, text: would.text });
      return { data: { notification_id: a.notification_id, ...res, reason: a.reason }, rowCount: res.queued };
    } catch (e) {
      if (e instanceof SmsError) throw new Error(e.message);
      throw e;
    }
  },
});

// ───────────────────────── read gap: email inbox ─────────────────────────


export const listEmailThreads = defineTool({
  name: "list_email_threads",
  title: "List email support threads",
  description:
    "Support email inbox threads (read-only), newest activity first: status open|assigned|closed, masked subject (best-effort), last direction (inbound = waiting on us), unread, message count, assignee. No addresses or message text. Filters: status, awaiting_reply.",
  roles: [...DESK],
  input: {
    status: z.enum(["open", "assigned", "closed"]).optional(),
    awaiting_reply: z.boolean().optional().describe("true = last message is inbound and the thread is not closed"),
    assigned_agent_id: uuidField("Staff member it is assigned to").optional(),
    limit: limitField,
    offset: offsetField,
  },
  handler: async (a) => {
    const { offset, from, to } = page(a);
    let q = supabaseAdmin
      .from("email_threads")
      .select("id, status, subject, assigned_agent_id, last_message_at, last_direction, unread_for_staff, message_count, user_id, created_at", { count: "exact" });
    if (a.status) q = q.eq("status", a.status);
    if (a.assigned_agent_id) q = q.eq("assigned_agent_id", a.assigned_agent_id);
    if (a.awaiting_reply) q = q.eq("last_direction", "inbound").neq("status", "closed");
    const { data, count } = must(await q.order("last_message_at", { ascending: false }).range(from, to));
    const items = (data as unknown as Record<string, unknown>[]).map(({ user_id, subject, ...x }) => ({
      ...x,
      subject: redactAiText(subject, 80),
      has_blink_account: Boolean(user_id),
    }));
    return { data: listResult(items, count, offset), rowCount: items.length };
  },
});

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const PEOPLE_ACTION_TOOLS: ToolDef<any>[] = [
  reviewRiderDocumentTool,
  requestRiderVerificationTool,
  reviewAgentDocumentTool,
  reviewAgentShopTool,
  assignSupportConversationTool,
  resolveSupportConversationTool,
  replySupportConversationTool,
  cancelAccountDeletionTool,
  sendNotificationSmsTool,
  listEmailThreads,
];
