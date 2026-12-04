// Staff review of a rider's verification documents: the logic behind the admin
// routes (src/routes/riders/admin-review.ts) and the staff MCP write tools
// (src/mcp/tools/people-actions.ts). One code path, so a decision made from the
// dashboard or from MCP does exactly the same: compare-and-swap write, rider
// taken offline and booked jobs released when approval is lost, notification.
import { releaseRiderRequests } from "./dispatch";
import { createNotification } from "./notifications";
import { releaseBookedJobs } from "./rider-release";
import {
  applyReview,
  applyVerificationRequest,
  requiredDocumentKeys,
  reviewNoticeKind,
  statusAfterVerificationRequest,
  type ReviewNoticeKind,
  type RiderDocumentKey,
  type RiderStoredDocuments,
  type RiderVerificationState,
  type RiderVerificationStatus,
} from "./rider-verification";
import { supabaseAdmin } from "./supabase";
import {
  loadRiderVerification,
  writeRiderDocumentsCAS,
  type RiderVerificationRow,
} from "../routes/riders/verification-shared";

export const DOC_LABELS: Record<
  RiderDocumentKey,
  { en: string; fr: string; ar: string; frFem: boolean }
> = {
  license_front: {
    en: "driving licence (front)",
    fr: "permis de conduire (recto)",
    ar: "رخصة القيادة (الوجه الأمامي)",
    frFem: false,
  },
  license_back: {
    en: "driving licence (back)",
    fr: "permis de conduire (verso)",
    ar: "رخصة القيادة (الوجه الخلفي)",
    frFem: false,
  },
  id_front: {
    en: "national ID (front)",
    fr: "carte d'identité (recto)",
    ar: "بطاقة التعريف الوطنية (الوجه الأمامي)",
    frFem: true,
  },
  id_back: {
    en: "national ID (back)",
    fr: "carte d'identité (verso)",
    ar: "بطاقة التعريف الوطنية (الوجه الخلفي)",
    frFem: true,
  },
  gray_card_front: {
    en: "gray card (front)",
    fr: "carte grise (recto)",
    ar: "البطاقة الرمادية (الوجه)",
    frFem: true,
  },
  gray_card_back: {
    en: "gray card (back)",
    fr: "carte grise (verso)",
    ar: "البطاقة الرمادية (الظهر)",
    frFem: true,
  },
  insurance: {
    en: "insurance certificate",
    fr: "attestation d'assurance",
    ar: "شهادة التأمين",
    frFem: true,
  },
};

export function noticeCopy(
  kind: ReviewNoticeKind,
  doc: RiderDocumentKey,
  note: string | null,
  wasApproved = false,
) {
  const l = DOC_LABELS[doc];
  const e = l.frFem ? "e" : "";
  const pronoun = l.frFem ? "la" : "le";
  const offline = {
    en: " You're now offline and can't take jobs until you re-upload it and it's approved.",
    fr: ` Vous êtes maintenant hors ligne et ne pouvez plus accepter de courses jusqu'à ce que vous ${pronoun} téléversiez à nouveau et qu'${l.frFem ? "elle" : "il"} soit approuvé${e}.`,
    ar: " أصبحت الآن غير متصل ولا يمكنك قبول الطلبات حتى تعيد رفعها ويتم قبولها.",
  };
  switch (kind) {
    case "approved":
      return {
        title: "You're verified",
        description:
          "Your documents are approved — you can go online and take jobs.",
        contentFr: {
          title: "Compte vérifié",
          description:
            "Vos documents sont approuvés — vous pouvez passer en ligne et accepter des courses.",
        },
        contentAr: {
          title: "تم التحقق من حسابك",
          description:
            "تمت الموافقة على وثائقك — يمكنك الآن الاتصال وقبول الطلبات.",
        },
      };
    case "document_rejected":
      return {
        title: "Document needs attention",
        description:
          (note
            ? `Your ${l.en} was not accepted: ${note}`
            : `Your ${l.en} was not accepted. Please upload it again.`) +
          (wasApproved ? offline.en : ""),
        contentFr: {
          title: "Document à revoir",
          description:
            (note
              ? `Votre ${l.fr} n'a pas été accepté${e} : ${note}`
              : `Votre ${l.fr} n'a pas été accepté${e}. Veuillez ${pronoun} téléverser à nouveau.`) +
            (wasApproved ? offline.fr : ""),
        },
        contentAr: {
          title: "وثيقة تحتاج إلى مراجعة",
          description:
            (note
              ? `لم يتم قبول ${l.ar}: ${note}`
              : `لم يتم قبول ${l.ar}. يرجى رفعها مرة أخرى.`) +
            (wasApproved ? offline.ar : ""),
        },
      };
    default:
      return {
        title: "Document verified",
        description: `Your ${l.en} was verified.`,
        contentFr: {
          title: "Document vérifié",
          description: `Votre ${l.fr} a été vérifié${e}.`,
        },
        contentAr: {
          title: "تم التحقق من الوثيقة",
          description: `تم التحقق من ${l.ar}.`,
        },
      };
  }
}

export function verificationRequestCopy(
  docs: RiderDocumentKey[],
  note: string,
  wasApproved: boolean,
) {
  const join = (items: string[], and: string) =>
    items.length <= 1
      ? items.join("")
      : `${items.slice(0, -1).join(", ")} ${and} ${items[items.length - 1]}`;
  const en = join(docs.map((k) => DOC_LABELS[k].en), "and");
  const fr = join(docs.map((k) => DOC_LABELS[k].fr), "et");
  const ar = join(docs.map((k) => DOC_LABELS[k].ar), "و");
  const offline = {
    en: " You're now offline and can't take jobs until you re-upload and it's approved.",
    fr: " Vous êtes maintenant hors ligne et ne pouvez plus accepter de courses tant que vous n'avez pas téléversé à nouveau et que la vérification n'est pas approuvée.",
    ar: " أصبحت الآن غير متصل ولا يمكنك قبول الطلبات حتى تعيد الرفع وتتم الموافقة.",
  };
  return {
    title: "New verification required",
    description: `Please re-upload: ${en}. ${note}${wasApproved ? offline.en : ""}`,
    contentFr: {
      title: "Nouvelle vérification requise",
      description: `Veuillez téléverser à nouveau : ${fr}. ${note}${wasApproved ? offline.fr : ""}`,
    },
    contentAr: {
      title: "مطلوب تحقق جديد",
      description: `يرجى إعادة رفع: ${ar}. ${note}${wasApproved ? offline.ar : ""}`,
    },
  };
}

// ─── Pure planning (no I/O) ──────────────────────────────────────────

export interface DocumentReviewInput {
  document: RiderDocumentKey;
  status: "verified" | "rejected";
  note?: string | null;
  /** The stored path being reviewed (stale guard). */
  path: string;
}

export type DocumentReviewPlan =
  | {
      ok: true;
      unchanged: boolean;
      next: RiderVerificationState;
      /** The rider loses approval: taken offline, booked jobs released. */
      losesApproval: boolean;
      notice: ReviewNoticeKind;
    }
  | { ok: false; error: "not_uploaded" | "stale" };

/** What a document decision would do, without doing it. */
export function planDocumentReview(
  current: RiderVerificationRow,
  input: DocumentReviewInput,
  reviewer: { id: string; at: string }
): DocumentReviewPlan {
  const res = applyReview(
    current,
    input.document,
    { status: input.status, note: input.note, path: input.path, reviewer },
    current.vehicle_type
  );
  if (!res.ok) return res;
  return {
    ok: true,
    unchanged: res.unchanged,
    next: res.state,
    losesApproval: res.state.verification_status !== "approved",
    notice: reviewNoticeKind(current.verification_status, res.state.verification_status, input.status),
  };
}

export type VerificationRequestPlan =
  | {
      ok: true;
      documents: RiderStoredDocuments;
      invalidated: RiderDocumentKey[];
      missing: RiderDocumentKey[];
      status: RiderVerificationStatus;
      /** An approved rider drops out of approval. */
      losesApproval: boolean;
    }
  | { ok: false; error: "not_required" };

/** What a "please re-upload these" request would do, without doing it. */
export function planVerificationRequest(
  current: RiderVerificationRow,
  keys: RiderDocumentKey[],
  note: string,
  reviewerId: string,
  nowIso: string
): VerificationRequestPlan {
  const required = requiredDocumentKeys(current.vehicle_type);
  if (keys.some((k) => !required.includes(k))) return { ok: false, error: "not_required" };
  const { documents, invalidated, missing } = applyVerificationRequest(current.documents, keys, note, reviewerId, nowIso);
  const status = statusAfterVerificationRequest(documents, current.vehicle_type);
  return {
    ok: true,
    documents,
    invalidated,
    missing,
    status,
    losesApproval: current.verification_status === "approved" && status !== "approved",
  };
}

// ─── Side-effectful operations (shared by the routes and MCP) ────────

/** Rider off the roster until re-approved: offline, open requests and booked jobs released. */
async function takeOffline(userId: string, why: string) {
  const { error } = await supabaseAdmin.from("rider_profiles").update({ is_available: false }).eq("user_id", userId);
  if (error) console.error(`[riders] could not set rider ${userId} offline after ${why}:`, error.message);
  await releaseRiderRequests(userId).catch(() => {});
  await releaseBookedJobs(userId);
}

export type ReviewDocumentOutcome =
  | { ok: true; unchanged: boolean; before: RiderVerificationRow; after: RiderVerificationState }
  | { ok: false; error: "not_found" | "stale" | "not_uploaded" | "conflict" | "unavailable" };

/**
 * Verify / reject one rider document. Compare-and-swap; on a lost race reload,
 * re-apply and retry once. Same decision already recorded: no write, no
 * second notification. `loadRiderVerification` may throw RiderDataUnavailableError.
 */
export async function reviewRiderDocument(
  userId: string,
  input: DocumentReviewInput,
  reviewerId: string
): Promise<ReviewDocumentOutcome> {
  const reviewer = { id: reviewerId, at: new Date().toISOString() };
  let current = await loadRiderVerification(userId);
  if (!current) return { ok: false, error: "not_found" };
  for (let attempt = 0; attempt < 2; attempt++) {
    const plan = planDocumentReview(current, input, reviewer);
    if (!plan.ok) return plan;
    if (plan.unchanged) return { ok: true, unchanged: true, before: current, after: current };
    const write = await writeRiderDocumentsCAS(userId, current.documents, plan.next.documents, plan.next.verification_status);
    if (write === "error") return { ok: false, error: "unavailable" };
    if (write === "conflict") {
      if (attempt === 0) {
        const reloaded = await loadRiderVerification(userId);
        if (!reloaded) return { ok: false, error: "not_found" };
        current = reloaded;
      }
      continue;
    }
    // Written. A rider who is no longer approved can't stay online, nor keep
    // the jobs they booked for later.
    if (plan.losesApproval) await takeOffline(userId, "de-approval");
    await createNotification({
      userId,
      role: "rider",
      type: "alert",
      ...noticeCopy(plan.notice, input.document, plan.next.documents[input.document]?.note ?? null, current.verification_status === "approved"),
      href: "/(rider)/profile/required-actions",
    }).catch(() => {});
    return { ok: true, unchanged: false, before: current, after: plan.next };
  }
  return { ok: false, error: "conflict" };
}

export type RequestVerificationOutcome =
  | { ok: true; verification_status: RiderVerificationStatus; invalidated: RiderDocumentKey[]; missing: RiderDocumentKey[] }
  | { ok: false; error: "not_found" | "not_required" | "conflict" | "unavailable" };

/** Ask the rider for a new verification of some documents (uploaded ones are rejected with the note). */
export async function requestRiderVerification(
  userId: string,
  keys: RiderDocumentKey[],
  note: string,
  reviewerId: string
): Promise<RequestVerificationOutcome> {
  let current = await loadRiderVerification(userId);
  if (!current) return { ok: false, error: "not_found" };
  for (let attempt = 0; attempt < 2; attempt++) {
    const plan = planVerificationRequest(current, keys, note, reviewerId, new Date().toISOString());
    if (!plan.ok) return plan;
    const write = await writeRiderDocumentsCAS(userId, current.documents, plan.documents, plan.status);
    if (write === "error") return { ok: false, error: "unavailable" };
    if (write === "conflict") {
      if (attempt === 0) {
        const reloaded = await loadRiderVerification(userId);
        if (!reloaded) return { ok: false, error: "not_found" };
        current = reloaded;
      }
      continue;
    }
    const wasApproved = current.verification_status === "approved";
    if (plan.losesApproval) await takeOffline(userId, "verification request");
    await createNotification({
      userId,
      role: "rider",
      type: "alert",
      ...verificationRequestCopy(keys, note, wasApproved),
      href: "/(rider)/profile/required-actions",
    }).catch(() => {});
    return { ok: true, verification_status: plan.status, invalidated: plan.invalidated, missing: plan.missing };
  }
  return { ok: false, error: "conflict" };
}
