// The SMS channel of staff notifications: text a notification's recipients
// through SMS Gate (the same Android-phone gateway as the OTP hook). Used by the
// dashboard's "Send now" (POST /notifications/admin/{id}/sms) and by scheduled
// sends (lib/scheduled-notifications.ts).
import { env } from "../config/env";
import { isSmsAvailable, sendSmsTo } from "./sms-gate";
import { smsPhone, smsSegments, smsText, type SmsLang, type SmsSource } from "./sms-text";
import { blockedUserIds } from "./notification-preferences";
import { supabaseAdmin } from "./supabase";

/** Numbers per SMS Gate request (the phone still sends one SMS per number). */
const BATCH = 50;
/** PostgREST returns at most 1000 rows; ids per `.in()` stay well under URL limits. */
const PAGE = 1000;
const ID_CHUNK = 200;

export type SmsErrorCode = "sms_not_configured" | "sms_over_limit" | "not_found" | "audience_changed";

export class SmsError extends Error {
  constructor(
    public readonly code: SmsErrorCode,
    message: string,
    public readonly max?: number
  ) {
    super(message);
  }
}

export interface SmsResult {
  /** Numbers SMS Gate accepted (the phone delivers them shortly after). */
  queued: number;
  /** Recipients without a usable phone number. */
  no_phone: number;
  /** Numbers in batches the gateway refused. */
  failed: number;
}

export async function smsStatus(): Promise<{ configured: boolean; max: number }> {
  return { configured: await isSmsAvailable(), max: env.SMS_BROADCAST_MAX };
}

/**
 * Whose notification settings apply to an SMS: its notification `type`, and
 * `onlyIds` = the users reached as customers (all of them when omitted). Users
 * whose settings stop the alert (SMS off, mute all, offers/rewards off) are left
 * out of the audience. Security types are never stopped.
 */
export interface SmsScope {
  type: string;
  onlyIds?: Set<string>;
}

/** Distinct E.164 numbers for these users (minus those whose settings stop this SMS), and how many had none usable. */
export async function phonesFor(
  userIds: string[],
  scope?: SmsScope
): Promise<{ phones: string[]; noPhone: number }> {
  let ids = [...new Set(userIds)];
  if (scope) {
    const candidates = scope.onlyIds ? ids.filter((id) => scope.onlyIds!.has(id)) : ids;
    const blocked = await blockedUserIds(candidates, "sms", scope.type);
    if (blocked.size) ids = ids.filter((id) => !blocked.has(id));
  }
  const phones = new Set<string>();
  let noPhone = 0;
  for (let i = 0; i < ids.length; i += ID_CHUNK) {
    const { data, error } = await supabaseAdmin
      .from("users")
      .select("id, phone_number")
      .in("id", ids.slice(i, i + ID_CHUNK));
    if (error) throw new Error(`[sms] phone lookup failed: ${error.message}`);
    for (const u of (data ?? []) as { phone_number: string | null }[]) {
      const p = smsPhone(u.phone_number);
      if (p) phones.add(p);
      else noPhone++;
    }
  }
  return { phones: [...phones], noPhone };
}

/**
 * Text these users. Refuses (SmsError, nothing sent) when the gateway isn't
 * configured or the audience is over SMS_BROADCAST_MAX numbers. A refused batch
 * is counted in `failed` and the rest still go out.
 */
export async function smsUsers(
  userIds: string[],
  text: string,
  /** What a confirmed dry-run showed; a different audience size or text is refused before anything is sent. */
  expect?: { phones?: number; text?: string },
  /** Applies the customers' notification settings (see SmsScope). */
  scope?: SmsScope
): Promise<SmsResult> {
  if (!(await isSmsAvailable())) throw new SmsError("sms_not_configured", "The SMS gateway is not configured on the server.");
  if (expect?.text !== undefined && expect.text !== text) {
    throw new SmsError("audience_changed", "The notification text changed since the preview. Preview it again.");
  }
  // The phone list is computed once and is exactly what gets texted.
  const { phones, noPhone } = await phonesFor(userIds, scope);
  if (expect?.phones !== undefined && expect.phones !== phones.length) {
    throw new SmsError(
      "audience_changed",
      `The audience changed since the preview (${expect.phones} numbers then, ${phones.length} now). Nothing was sent; preview it again.`
    );
  }
  if (phones.length > env.SMS_BROADCAST_MAX) {
    throw new SmsError(
      "sms_over_limit",
      `SMS is limited to ${env.SMS_BROADCAST_MAX} numbers per send; this audience has ${phones.length}.`,
      env.SMS_BROADCAST_MAX
    );
  }
  let queued = 0;
  let failed = 0;
  for (let i = 0; i < phones.length; i += BATCH) {
    const batch = phones.slice(i, i + BATCH);
    try {
      await sendSmsTo(batch, text);
      queued += batch.length;
    } catch (e) {
      failed += batch.length;
      console.error("[sms] batch refused:", (e as Error).message);
    }
  }
  return { queued, no_phone: noPhone, failed };
}

/** Every user a notification was delivered to (one per user, whatever the role feeds). */
async function recipientIds(notificationId: string): Promise<{ ids: string[]; customerIds: Set<string> }> {
  const ids = new Set<string>();
  const customerIds = new Set<string>();
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await supabaseAdmin
      .from("notification_recipients")
      .select("user_id, role")
      .eq("notification_id", notificationId)
      .order("user_id")
      .range(from, from + PAGE - 1);
    if (error) throw new Error(`[sms] recipients lookup failed: ${error.message}`);
    for (const r of (data ?? []) as { user_id: string; role: string }[]) {
      ids.add(r.user_id);
      if (r.role === "customer") customerIds.add(r.user_id);
    }
    if (!data || data.length < PAGE) break;
  }
  return { ids: [...ids], customerIds };
}

export interface SmsPlan {
  /** The exact text that would be sent. */
  text: string;
  recipients: number;
  /** Distinct numbers that would be texted. */
  phones: number;
  no_phone: number;
  /** SMS parts per number. */
  segments: number;
  max: number;
  over_limit: boolean;
  configured: boolean;
}

async function loadNotification(notificationId: string) {
  const { data: notif, error } = await supabaseAdmin
    .from("notifications")
    .select("type, title, description, content_eng, content_fr, content_ar")
    .eq("id", notificationId)
    .maybeSingle();
  if (error) throw new Error(`[sms] notification lookup failed: ${error.message}`);
  if (!notif) throw new SmsError("not_found", "Notification not found.");
  return notif as SmsSource & { type: string };
}

/** What texting a notification would do (rendered text, recipient and number counts), without sending. */
export async function planSmsNotification(notificationId: string, lang: SmsLang): Promise<SmsPlan> {
  const notif = await loadNotification(notificationId);
  const text = smsText(notif, lang);
  const { ids, customerIds } = await recipientIds(notificationId);
  const { phones, noPhone } = await phonesFor(ids, { type: notif.type, onlyIds: customerIds });
  return {
    text,
    recipients: ids.length,
    phones: phones.length,
    no_phone: noPhone,
    segments: smsSegments(text),
    max: env.SMS_BROADCAST_MAX,
    over_limit: phones.length > env.SMS_BROADCAST_MAX,
    configured: await isSmsAvailable(),
  };
}

/** Text the recipients of an existing notification, in one language. */
export async function smsNotification(
  notificationId: string,
  lang: SmsLang,
  expect?: { phones?: number; text?: string }
): Promise<SmsResult> {
  const notif = await loadNotification(notificationId);
  const { ids, customerIds } = await recipientIds(notificationId);
  return smsUsers(ids, smsText(notif, lang), expect, { type: notif.type, onlyIds: customerIds });
}
