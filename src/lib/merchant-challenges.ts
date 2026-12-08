// Merchant challenge progress + settlement. Progress is derived from the orders placed with the
// merchant's stores inside the challenge window, counted from when they joined: delivered ones move
// it forward; orders the store rejected or canceled count against `max_cancellations`. A joined
// challenge is settled lazily on read (as rider-challenges do): won as soon as the target is
// reached (reward credited to the merchant's Blink Cash wallet, once), lost when the cancellation
// limit is exceeded or it ends short of the target.
import { supabaseAdmin } from "./supabase";
import { postChallengeReward } from "./wallet";

type Row = Record<string, any>;
const NEW_FOR_MS = 7 * 24 * 60 * 60 * 1000;
/** Challenge hour windows are Algeria local time (UTC+1, no DST). */
const LOCAL_OFFSET_H = 1;

const localHour = (iso: string) => (new Date(iso).getUTCHours() + LOCAL_OFFSET_H) % 24;

export function inWindow(c: Row, iso: string) {
  if (c.hour_from == null || c.hour_to == null) return true;
  const h = localHour(iso);
  return c.hour_from <= c.hour_to ? h >= c.hour_from && h < c.hour_to : h >= c.hour_from || h < c.hour_to;
}

export type OrderFact = { status: string; canceled_by: string | null; created_at: string };

/** An order the store lost: rejected by the store, or canceled by the merchant. */
export const isStoreCancellation = (o: OrderFact) =>
  o.status === "merchant_rejected" || (o.status === "canceled" && o.canceled_by === "merchant");

/** Delivered orders and store cancellations inside the challenge, since the merchant joined. */
export function countProgress(c: Row, joinedAt: string, orders: readonly OrderFact[]) {
  const since = [c.starts_at, joinedAt].sort().pop()!;
  let progress = 0;
  let cancellations = 0;
  for (const o of orders) {
    if (o.created_at < since || o.created_at >= c.ends_at || !inWindow(c, o.created_at)) continue;
    if (o.status === "delivered") progress++;
    else if (isStoreCancellation(o)) cancellations++;
  }
  return { progress, cancellations };
}

/** Challenges for a merchant (active ones + any they took part in), settled. */
export async function merchantChallenges(merchantId: string, onlyId?: string) {
  const nowIso = new Date().toISOString();
  let q = supabaseAdmin.from("merchant_challenges").select("*").eq("is_active", true);
  if (onlyId) q = q.eq("id", onlyId);
  const [{ data: challenges }, { data: parts }] = await Promise.all([
    q.order("ends_at", { ascending: true }),
    supabaseAdmin.from("merchant_challenge_participants").select("*").eq("merchant_id", merchantId),
  ]);
  const partBy = new Map((parts ?? []).map((p) => [p.challenge_id, p]));
  const joined = (challenges ?? []).filter((c) => partBy.get(c.id));

  // One orders read covering every joined window.
  let orders: OrderFact[] = [];
  if (joined.length) {
    const from = joined.map((c) => [c.starts_at, partBy.get(c.id)!.joined_at].sort().pop()!).sort()[0];
    const { data: stores } = await supabaseAdmin.from("stores").select("id").eq("owner_id", merchantId);
    const storeIds = (stores ?? []).map((s) => s.id as string);
    if (storeIds.length) {
      const { data } = await supabaseAdmin
        .from("orders")
        .select("status, canceled_by, created_at")
        .in("store_id", storeIds)
        .in("status", ["delivered", "merchant_rejected", "canceled"])
        .gte("created_at", from);
      orders = (data ?? []) as OrderFact[];
    }
  }

  const out = [];
  for (const c of challenges ?? []) {
    const p = partBy.get(c.id);
    const ended = c.ends_at <= nowIso;
    if (!p && ended) continue; // missed challenges aren't shown

    const { progress, cancellations } = p ? countProgress(c, p.joined_at, orders) : { progress: 0, cancellations: 0 };

    let status: "available" | "ongoing" | "won" | "lost" | "gave_up" = p ? "ongoing" : "available";
    if (p && p.status !== "joined") {
      status = p.status;
    } else if (p) {
      const overLimit = c.max_cancellations != null && cancellations > c.max_cancellations;
      const next = progress >= c.target_orders && !overLimit ? "won" : overLimit || ended ? "lost" : null;
      if (next) {
        // Settle once (conditional on still `joined` so a reward is never doubled).
        const { data: settled } = await supabaseAdmin
          .from("merchant_challenge_participants")
          .update({ status: next, settled_at: nowIso, reward_amount: next === "won" ? c.reward_amount : null })
          .eq("challenge_id", c.id)
          .eq("merchant_id", merchantId)
          .eq("status", "joined")
          .select("merchant_id");
        if (next === "won" && settled?.length) {
          await postChallengeReward(c.id, merchantId, Number(c.reward_amount), "merchant");
        }
        status = next;
      }
    }

    out.push({
      id: c.id,
      title: c.title,
      image_url: c.image_url ?? null,
      rules: c.rules,
      reward_amount: Number(c.reward_amount),
      status,
      is_new: !p && Date.now() - new Date(c.created_at).getTime() < NEW_FOR_MS,
      starts_at: c.starts_at,
      ends_at: c.ends_at,
      progress_current: Math.min(progress, c.target_orders),
      progress_target: c.target_orders,
      cancellations,
      max_cancellations: c.max_cancellations ?? null,
    });
  }
  return out;
}
