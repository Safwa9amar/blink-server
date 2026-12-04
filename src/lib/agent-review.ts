// Staff review of agents: the commercial-register scans and the shops. The logic
// behind src/routes/agents/admin-review.ts and the staff MCP write tools
// (src/mcp/tools/people-actions.ts), so both do the same thing: the status
// write, then the notification to the agent.
import { createNotification } from "./notifications";
import { supabaseAdmin } from "./supabase";

export const AGENT_DOCUMENT_KEYS = ["commercial_register_front", "commercial_register_back"] as const;
export type AgentDocumentKey = (typeof AGENT_DOCUMENT_KEYS)[number];
export type ShopReviewStatus = "under_review" | "active" | "rejected";

type Row = Record<string, any>;

/** The stored document entry with its decision applied (pure). A reason is kept only on a rejection. */
export function applyAgentDocumentDecision(
  documents: Row | null | undefined,
  key: AgentDocumentKey,
  status: "verified" | "rejected",
  reason?: string | null
): { ok: true; documents: Row } | { ok: false; error: "not_uploaded" } {
  const docs = { ...(documents ?? {}) };
  if (!docs[key]?.url) return { ok: false, error: "not_uploaded" };
  docs[key] = { ...docs[key], status, reason: status === "rejected" ? reason ?? null : null };
  return { ok: true, documents: docs };
}

export type ReviewAgentDocumentOutcome =
  | { ok: true; profile: Row }
  | { ok: false; error: "not_found" | "not_uploaded" | "update_failed"; message?: string };

/** Verify / reject an agent's commercial register scan; a rejection notifies the agent. */
export async function reviewAgentDocument(
  userId: string,
  key: AgentDocumentKey,
  status: "verified" | "rejected",
  reason?: string | null
): Promise<ReviewAgentDocumentOutcome> {
  const { data: profile } = await supabaseAdmin
    .from("agent_profiles")
    .select("*")
    .eq("user_id", userId)
    .maybeSingle();
  if (!profile) return { ok: false, error: "not_found" };
  const applied = applyAgentDocumentDecision(profile.documents, key, status, reason);
  if (!applied.ok) return applied;

  const { data, error } = await supabaseAdmin
    .from("agent_profiles")
    .update({ documents: applied.documents })
    .eq("user_id", userId)
    .select()
    .single();
  if (error || !data) return { ok: false, error: "update_failed", message: error?.message ?? "Update failed" };

  if (status === "rejected") {
    await createNotification({
      userId,
      role: "agent",
      type: "alert",
      title: "Document needs attention",
      description: reason ?? "Please re-upload your commercial register.",
      contentFr: {
        title: "Document à revoir",
        description: reason ?? "Veuillez téléverser à nouveau votre registre de commerce.",
      },
      contentAr: {
        title: "وثيقة تحتاج إلى مراجعة",
        description: reason ?? "يرجى إعادة رفع السجل التجاري الخاص بك.",
      },
      href: "/(agent)/profile/required-actions",
    }).catch(() => {});
  }
  return { ok: true, profile: data };
}

/** Approve (`active`), reject or reset (`under_review`) an agent shop; approve/reject notify the agent. Null when the shop is gone. */
export async function reviewAgentShop(id: string, review_status: ShopReviewStatus): Promise<Row | null> {
  const { data, error } = await supabaseAdmin
    .from("agent_shops")
    .update({ review_status })
    .eq("id", id)
    .select()
    .single();
  if (error || !data) return null;

  if (review_status !== "under_review") {
    const ok = review_status === "active";
    await createNotification({
      userId: data.user_id,
      role: "agent",
      type: "alert",
      title: ok ? "Shop approved" : "Shop not approved",
      description: ok
        ? `${data.shop_name} is verified — riders can now find it.`
        : `${data.shop_name} could not be verified. Check its details and documents.`,
      contentFr: {
        title: ok ? "Point de vente approuvé" : "Point de vente refusé",
        description: ok
          ? `${data.shop_name} est vérifié — les livreurs peuvent maintenant le trouver.`
          : `${data.shop_name} n'a pas pu être vérifié. Vérifiez ses informations et documents.`,
      },
      contentAr: {
        title: ok ? "تمت الموافقة على المتجر" : "لم تتم الموافقة على المتجر",
        description: ok
          ? `تم التحقق من ${data.shop_name} — يمكن للسائقين الآن العثور عليه.`
          : `تعذر التحقق من ${data.shop_name}. تحقق من بياناته ووثائقه.`,
      },
      href: `/(agent)/profile/my-shops/${data.id}`,
    }).catch(() => {});
  }
  return data;
}
