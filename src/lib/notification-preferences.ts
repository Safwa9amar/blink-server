// A customer's notification settings and who they stop.
//
// Stored in notification_preferences (one row per user, none = everything on).
// What a switch does:
//   mute_all        no push, SMS or email for non-security notifications
//   push / sms / email   that channel off
//   special_offers  offer + promo notifications off
//   rewards         benefit + deposit (bonus) notifications off
// Security notifications (types `security` and `alert`: login alerts, account
// recovery) are NEVER switched off by any of these; the app shows them as
// "always on". The in-app feed always keeps every notification: the settings
// only stop the alerts that reach the phone or inbox.
import { supabaseAdmin } from "./supabase";

export type PreferenceChannel = "push" | "sms" | "email";

export interface NotificationPreferences {
  mute_all: boolean;
  push_enabled: boolean;
  sms_enabled: boolean;
  email_enabled: boolean;
  special_offers: boolean;
  rewards: boolean;
}

export const DEFAULT_NOTIFICATION_PREFERENCES: NotificationPreferences = {
  mute_all: false,
  push_enabled: true,
  sms_enabled: true,
  email_enabled: true,
  special_offers: true,
  rewards: true,
};

const COLUMNS = "mute_all, push_enabled, sms_enabled, email_enabled, special_offers, rewards";

/** Notification types that are security-critical and always get through. */
export const MANDATORY_NOTIFICATION_TYPES: readonly string[] = ["security", "alert"];

const CHANNEL_FLAG: Record<PreferenceChannel, keyof NotificationPreferences> = {
  push: "push_enabled",
  sms: "sms_enabled",
  email: "email_enabled",
};

/** The switch a notification type belongs to, or null when only mute / channel apply. */
function categoryFlag(type: string): keyof NotificationPreferences | null {
  if (type === "offer" || type === "promo") return "special_offers";
  if (type === "benefit" || type === "deposit") return "rewards";
  return null;
}

/** May a notification of this type reach the user over this channel? */
export function notificationAllowed(
  prefs: NotificationPreferences,
  channel: PreferenceChannel,
  type: string
): boolean {
  if (MANDATORY_NOTIFICATION_TYPES.includes(type)) return true;
  if (prefs.mute_all) return false;
  if (!prefs[CHANNEL_FLAG[channel]]) return false;
  const category = categoryFlag(type);
  return category ? prefs[category] : true;
}

export async function getNotificationPreferences(userId: string): Promise<NotificationPreferences> {
  const { data, error } = await supabaseAdmin
    .from("notification_preferences")
    .select(COLUMNS)
    .eq("user_id", userId)
    .maybeSingle();
  if (error) {
    // Never block a send on a settings read: fall back to "everything on".
    console.error("[notification-preferences] read failed", error.message);
    return DEFAULT_NOTIFICATION_PREFERENCES;
  }
  return { ...DEFAULT_NOTIFICATION_PREFERENCES, ...(data ?? {}) };
}

export async function saveNotificationPreferences(
  userId: string,
  patch: Partial<NotificationPreferences>
): Promise<{ ok: true; prefs: NotificationPreferences } | { ok: false; error: string }> {
  const current = await getNotificationPreferences(userId);
  const next = { ...current, ...patch };
  const { error } = await supabaseAdmin
    .from("notification_preferences")
    .upsert({ user_id: userId, ...next }, { onConflict: "user_id" });
  if (error) return { ok: false, error: error.message };
  return { ok: true, prefs: next };
}

/** Does this user's saved setting allow this alert? (one read; no row = yes) */
export async function userAllows(
  userId: string,
  channel: PreferenceChannel,
  type: string
): Promise<boolean> {
  if (MANDATORY_NOTIFICATION_TYPES.includes(type)) return true;
  return notificationAllowed(await getNotificationPreferences(userId), channel, type);
}

/**
 * The users (of `userIds`) whose settings stop `type` over `channel`. Only users
 * with a saved row can be in it. Reads in chunks; a failed read blocks no one.
 */
export async function blockedUserIds(
  userIds: string[],
  channel: PreferenceChannel,
  type: string
): Promise<Set<string>> {
  const blocked = new Set<string>();
  if (MANDATORY_NOTIFICATION_TYPES.includes(type) || userIds.length === 0) return blocked;
  const CHUNK = 200;
  for (let i = 0; i < userIds.length; i += CHUNK) {
    const { data, error } = await supabaseAdmin
      .from("notification_preferences")
      .select(`user_id, ${COLUMNS}`)
      .in("user_id", userIds.slice(i, i + CHUNK));
    if (error) {
      console.error("[notification-preferences] bulk read failed", error.message);
      continue;
    }
    for (const row of (data ?? []) as unknown as (NotificationPreferences & { user_id: string })[]) {
      if (!notificationAllowed(row, channel, type)) blocked.add(row.user_id);
    }
  }
  return blocked;
}
