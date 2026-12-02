import { supabaseAdmin } from "./supabase";
import { createNotification } from "./notifications";
import { getReferralSettings } from "./referral-settings";

const DAY_MS = 86_400_000;
export const REFERRAL_REWARD_AMOUNT = 500; // 500 DZD
export const REFERRAL_DISCOUNT_AMOUNT = 500; // 500 DZD
export const REFERRAL_MIN_ORDER = 1000; // 1000 DZD minimum order for welcome coupon
// The constants above are the fallback; the live values come from referral_settings
// (src/lib/referral-settings.ts), snapshotted on each referral row when it is created.

/**
 * Referral status as the customer app knows it. Staff can hold a referral
 * (status `held`); the app only has completed | pending | cancelled, so held shows as pending.
 */
export function toAppReferralStatus(status: string | null | undefined): "completed" | "pending" | "cancelled" {
  if (status === "completed") return "completed";
  if (status === "cancelled") return "cancelled";
  return "pending";
}

function obscurePhone(phone?: string | null): string {
  if (!phone) return "+213 ••• •••";
  const cleaned = phone.trim();
  if (cleaned.length < 8) return cleaned;
  const start = cleaned.slice(0, 7);
  const end = cleaned.slice(-2);
  return `${start} ••• ${end}`;
}

// Where an invite link sends a friend. blink.com isn't ours: default to the Play
// listing, passing the code as the install referrer. REFERRAL_INVITE_BASE_URL
// (e.g. a landing page) overrides it; the code is appended as `?code=`.
const PLAY_LISTING = "https://play.google.com/store/apps/details?id=com.astro0666.blink";

export function referralInviteUrl(code: string, base = process.env.REFERRAL_INVITE_BASE_URL): string {
  const c = encodeURIComponent(code);
  if (base?.trim()) {
    const b = base.trim().replace(/\/+$/, "");
    return `${b}${b.includes("?") ? "&" : "?"}code=${c}`;
  }
  return `${PLAY_LISTING}&referrer=${encodeURIComponent(`referral_code=${code}`)}`;
}

export function formatReferralCodeFromCustomerId(customerId: string): string {
  const num = customerId.replace(/[^0-9]/g, "");
  return num ? `BLINK-${num}` : customerId;
}

/**
 * Resolve a referral code string to the owning referrer user row.
 * Handles formats: "BLINK-100009", "BK-CU-100009", or "100009".
 */
export async function resolveReferrerByCode(code: string) {
  const clean = code.trim().toUpperCase();
  const num = clean.replace(/[^0-9]/g, "");

  // Search by exact customer_id or partial match
  const candidateCustomerIds = [clean, `BK-CU-${num}`].filter(Boolean);

  const { data: profiles } = await supabaseAdmin
    .from("customer_profiles")
    .select("user_id, customer_id")
    .in("customer_id", candidateCustomerIds);

  const profile = profiles?.[0];
  if (!profile) return null;

  const { data: user } = await supabaseAdmin
    .from("users")
    .select("id, first_name, last_name, phone_number")
    .eq("id", profile.user_id)
    .maybeSingle();

  if (!user) return null;

  return {
    user,
    customerId: profile.customer_id,
    referralCode: formatReferralCodeFromCustomerId(profile.customer_id),
  };
}

/**
 * Fetch full dashboard data for a customer's Share & Earn surface.
 */
export async function getReferralOverview(userId: string) {
  // 1. Get user's customer profile
  const { data: customerProfile } = await supabaseAdmin
    .from("customer_profiles")
    .select("customer_id")
    .eq("user_id", userId)
    .maybeSingle();

  // Never fall back to a made-up id: it could be another customer's code.
  if (!customerProfile?.customer_id) throw new Error("Customer profile not found.");
  const referralCode = formatReferralCodeFromCustomerId(customerProfile.customer_id);
  const inviteUrl = referralInviteUrl(referralCode);

  // 2. Fetch referrals where user is the referrer
  const { data: rows } = await supabaseAdmin
    .from("referrals")
    .select("*")
    .eq("referrer_id", userId)
    .order("created_at", { ascending: false });

  const referralRows = rows ?? [];
  const completed = referralRows.filter((r) => r.status === "completed");
  const pending = referralRows.filter((r) => toAppReferralStatus(r.status) === "pending");
  const settings = await getReferralSettings();

  const totalEarned = completed.reduce((sum, r) => sum + Number(r.reward_amount ?? settings.reward_amount), 0);

  // 3. Check if current user was invited by someone
  const { data: appliedRow } = await supabaseAdmin
    .from("referrals")
    .select("referral_code, discount_amount, created_at")
    .eq("referred_id", userId)
    .maybeSingle();

  const formattedReferrals = referralRows.map((r) => {
    const createdDate = new Date(r.created_at);
    const diffDays = Math.floor((Date.now() - createdDate.getTime()) / DAY_MS);
    const dateLabel =
      diffDays === 0
        ? "Today"
        : diffDays === 1
          ? "Yesterday"
          : `${diffDays} days ago`;

    return {
      id: r.id,
      friend_name: r.friend_name || "Blink Friend",
      friend_phone: r.friend_phone || "+213 ••• •••",
      status: toAppReferralStatus(r.status),
      reward: Number(r.reward_amount ?? settings.reward_amount),
      date: dateLabel,
      service: r.service_type || "delivery",
      claimed: r.status === "completed",
    };
  });

  return {
    referral_code: referralCode,
    invite_url: inviteUrl,
    reward_amount: settings.reward_amount,
    currency: "DZD",
    stats: {
      total_earned: totalEarned,
      successful_referrals: completed.length,
      pending_invites: pending.length,
      available_balance: totalEarned,
    },
    referrals: formattedReferrals,
    applied_referral: appliedRow
      ? {
          code: appliedRow.referral_code,
          discount_amount: Number(appliedRow.discount_amount ?? settings.discount_amount),
          applied_at: appliedRow.created_at,
        }
      : null,
  };
}

/**
 * Apply a friend's referral code.
 * Issues the welcome discount coupon to the new user and records the pending referral.
 */
export async function applyFriendReferral(referredUserId: string, code: string) {
  const cleanCode = code.trim().toUpperCase();

  // Staff can switch the programme off: no new codes, pending referrals still complete.
  const settings = await getReferralSettings();
  if (!settings.enabled) {
    throw new Error("Referral codes are not available right now. Please try again later.");
  }

  // 1. Verify user hasn't already applied a code
  const { data: existing } = await supabaseAdmin
    .from("referrals")
    .select("id")
    .eq("referred_id", referredUserId)
    .maybeSingle();

  if (existing) {
    throw new Error("You have already applied a referral code.");
  }

  // 2. Resolve referrer
  const resolved = await resolveReferrerByCode(cleanCode);
  if (!resolved) {
    throw new Error("Invalid referral code. Please check and try again.");
  }

  if (resolved.user.id === referredUserId) {
    throw new Error("You cannot use your own referral code.");
  }

  // The welcome coupon is for a first order: customers who already finished one can't apply a code.
  const { count: finished } = await supabaseAdmin
    .from("orders")
    .select("id", { count: "exact", head: true })
    .eq("customer_id", referredUserId)
    .eq("status", "delivered");
  if ((finished ?? 0) > 0) {
    throw new Error("Referral codes are for new customers only.");
  }

  // 3. Get referred user details
  const { data: referredUser } = await supabaseAdmin
    .from("users")
    .select("first_name, last_name, phone_number")
    .eq("id", referredUserId)
    .single();

  const friendName = [referredUser?.first_name, referredUser?.last_name]
    .filter(Boolean)
    .join(" ") || "Blink Friend";
  const friendPhone = obscurePhone(referredUser?.phone_number);

  // 4. Claim the referral first: `referred_id` is unique, so of two concurrent
  //    applies only one gets here, and only that one issues a coupon.
  const { data: referral, error: refErr } = await supabaseAdmin
    .from("referrals")
    .insert({
      referrer_id: resolved.user.id,
      referred_id: referredUserId,
      referral_code: cleanCode,
      status: "pending",
      reward_amount: settings.reward_amount,
      discount_amount: settings.discount_amount,
      friend_name: friendName,
      friend_phone: friendPhone,
      service_type: "delivery",
    })
    .select()
    .single();

  if (refErr) {
    if (refErr.code === "23505") throw new Error("You have already applied a referral code.");
    throw new Error(refErr.message);
  }

  // 5. Issue the 500 DZD welcome coupon to the referred user and link it.
  const couponCode = `REF-${cleanCode.slice(-6)}-${Math.random().toString(36).slice(2, 6).toUpperCase()}`;
  const { data: coupon, error: couponErr } = await supabaseAdmin
    .from("customer_coupons")
    .insert({
      user_id: referredUserId,
      code: couponCode,
      type: "others",
      title: "Welcome Referral Discount",
      description: `${settings.discount_amount} DZD off on your first Blink order or ride`,
      discount_type: "fixed",
      discount_value: settings.discount_amount,
      min_order: settings.min_order,
      source: "referral",
      expires_at: new Date(Date.now() + 30 * DAY_MS).toISOString(),
    })
    .select()
    .single();

  if (couponErr) {
    console.error("[referrals] Failed to create coupon", couponErr.message);
  } else if (coupon) {
    await supabaseAdmin.from("referrals").update({ coupon_id: coupon.id }).eq("id", referral.id);
  }

  // 6. Notify the referrer that a friend joined with their code
  await createNotification({
    userId: resolved.user.id,
    role: "customer",
    type: "promo",
    title: "Friend joined using your invite!",
    description: `${friendName} joined Blink with your code. You will earn ${settings.reward_amount} DZD when they complete their first order!`,
    contentFr: {
      title: "Un ami s'est inscrit avec votre code !",
      description: `${friendName} a rejoint Blink. Vous gagnerez ${settings.reward_amount} DZD dès sa première commande terminée !`,
    },
    contentAr: {
      title: "انضم صديق باستخدام دعوتك!",
      description: `انضم ${friendName} إلى Blink. ستربح ${settings.reward_amount} دج فور إتمامه لطلبه الأول!`,
    },
  }).catch(() => null);

  return {
    referral,
    discount_amount: settings.discount_amount,
    coupon_code: couponCode,
  };
}

/**
 * Triggered on first order/ride completion of a customer.
 * Credits the referrer and closes the pending referral.
 */
export async function completeReferralIfEligible(referredUserId: string, orderId?: string) {
  const { data: pendingRef } = await supabaseAdmin
    .from("referrals")
    .select("*")
    .eq("referred_id", referredUserId)
    .eq("status", "pending")
    .maybeSingle();

  // Only `pending` pays: a held or cancelled referral never completes.
  if (!pendingRef) return;
  const reward = Number(pendingRef.reward_amount ?? (await getReferralSettings()).reward_amount);

  const now = new Date().toISOString();

  // 1. Mark referral as completed — only if still pending, so two concurrent
  //    "delivered" updates can't both pay the referrer.
  const { data: closed } = await supabaseAdmin
    .from("referrals")
    .update({
      status: "completed",
      completed_at: now,
      order_id: orderId ?? null,
    })
    .eq("id", pendingRef.id)
    .eq("status", "pending")
    .select("id");
  if (!closed?.length) return;

  // 2. Issue the reward coupon to the referrer (amount snapshotted on the row)
  const rewardCode = `REWARD-${Math.random().toString(36).slice(2, 8).toUpperCase()}`;
  await supabaseAdmin.from("customer_coupons").insert({
    user_id: pendingRef.referrer_id,
    code: rewardCode,
    type: "others",
    title: "Referral Reward",
    description: `${reward} DZD referral reward for inviting a friend`,
    discount_type: "fixed",
    discount_value: reward,
    min_order: 500,
    source: "referral",
    expires_at: new Date(Date.now() + 60 * DAY_MS).toISOString(),
  });

  // 3. Notify referrer about the earned reward
  await createNotification({
    userId: pendingRef.referrer_id,
    role: "customer",
    type: "promo",
    title: "Referral reward earned! 🎉",
    description: `Your friend ${pendingRef.friend_name || ""} completed their first order. ${reward} DZD has been credited to your rewards!`,
    contentFr: {
      title: "Récompense de parrainage gagnée ! 🎉",
      description: `Votre ami ${pendingRef.friend_name || ""} a terminé sa première commande. ${reward} DZD ont été crédités sur vos récompenses !`,
    },
    contentAr: {
      title: "تم كسب مكافأة الإحالة! 🎉",
      description: `أتم صديقك ${pendingRef.friend_name || ""} طلبه الأول. تم إضافة ${reward} دج إلى مكافآتك!`,
    },
  }).catch(() => null);
}

/**
 * After staff release a held referral: if the friend already has a delivered
 * order, complete it through the normal path (conditional on `pending`, so a
 * referral is never completed or paid twice).
 */
export async function completeReleasedReferral(referredUserId: string) {
  const { data: delivered } = await supabaseAdmin
    .from("orders")
    .select("id")
    .eq("customer_id", referredUserId)
    .eq("status", "delivered")
    .order("created_at", { ascending: true })
    .limit(1);
  const orderId = delivered?.[0]?.id as string | undefined;
  if (!orderId) return false;
  await completeReferralIfEligible(referredUserId, orderId);
  return true;
}
