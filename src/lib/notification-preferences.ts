// A customer's notification settings and who they stop.
//
// Stored in notification_preferences (one row per user, none = everything on).
// These settings control MARKETING / promotional messages only (types in
// MARKETING_NOTIFICATION_TYPES: offers, promos, rewards, news, announcements).
// Transactional ones (order, ride, courier, delivery status, security, alert,
// OTP / PIN / account) are ALWAYS sent, whatever the switches say.
// What a switch does, for marketing types:
//   mute_all        no push, SMS or email
//   push / sms      that channel off (email_enabled is stored but nothing sends
//                   email from these types yet; the app hides that toggle)
//   special_offers  offer + promo notifications off
//   rewards         benefit + deposit (bonus) notifications off
// The in-app feed always keeps every notification: the settings only stop the
// alerts that reach the phone or inbox.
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

/** The only notification types the preferences can stop; every other type always gets through. */
export const MARKETING_NOTIFICATION_TYPES: readonly string[] = [
  "offer",
  "promo",
  "benefit",
  "deposit",
  "news",
  "announcement",
  "improvement",
];

/** Do the preferences apply to this notification type at all? (transactional / security: no) */
const isPreferenceGated = (type: string) => MARKETING_NOTIFICATION_TYPES.includes(type);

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
  if (!isPreferenceGated(type)) return true;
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
  // Upsert ONLY the patched columns (+ user_id): a concurrent toggle of another
  // switch is never overwritten by a stale read-merge. Unset columns keep their
  // stored value (or the column default on first insert).
  const cols = Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined));
  const { error } = await supabaseAdmin
    .from("notification_preferences")
    .upsert({ user_id: userId, ...cols }, { onConflict: "user_id" });
  if (error) return { ok: false, error: error.message };
  return { ok: true, prefs: await getNotificationPreferences(userId) };
}

/** Does this user's saved setting allow this alert? (one read; no row = yes) */
export async function userAllows(
  userId: string,
  channel: PreferenceChannel,
  type: string
): Promise<boolean> {
  if (!isPreferenceGated(type)) return true;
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
  if (!isPreferenceGated(type) || userIds.length === 0) return blocked;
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
