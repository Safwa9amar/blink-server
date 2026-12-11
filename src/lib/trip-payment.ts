// How the customer of a trip's job pays, for the rider's trip rows (payment_method / cash_to_collect).
// A trip belongs to one order, or to a whole multi-store checkout (the trip sits on the lead order): the
// checkout's live orders are paid one way and the rider collects the sum of their cash totals.
import { cashToCollect, jobPaymentMethod, type PaymentMethod } from "./order-payments";
import { supabaseAdmin } from "./supabase";

type Row = Record<string, any>;

export type TripPayment = { payment_method: PaymentMethod; cash_to_collect: number };

const CASH_NOTHING: TripPayment = { payment_method: "cash", cash_to_collect: 0 };

/** Adds payment_method / cash_to_collect to each trip row (a trip with no order: cash, nothing known to collect). */
export async function attachTripPayment<T extends Row>(trips: readonly T[]): Promise<(T & TripPayment)[]> {
  const orderIds = [...new Set(trips.map((t) => t.order_id as string | null).filter((id): id is string => !!id))];
  if (!orderIds.length) return trips.map((t) => ({ ...t, ...CASH_NOTHING }));

  const { data: leads } = await supabaseAdmin.from("orders").select("id, total, payment_method, checkout_id").in("id", orderIds);
  const leadBy = new Map((leads ?? []).map((o) => [o.id as string, o as Row]));
  const checkoutIds = [...new Set((leads ?? []).map((o) => o.checkout_id as string | null).filter((id): id is string => !!id))];
  const { data: siblings } = checkoutIds.length
    ? await supabaseAdmin
        .from("orders")
        .select("id, total, payment_method, checkout_id, status")
        .in("checkout_id", checkoutIds)
        .not("status", "in", "(canceled,merchant_rejected)")
    : { data: [] as Row[] };

  return trips.map((t) => {
    const lead = t.order_id ? leadBy.get(t.order_id as string) : undefined;
    if (!lead) return { ...t, ...CASH_NOTHING };
    const group = lead.checkout_id ? (siblings ?? []).filter((o) => o.checkout_id === lead.checkout_id) : [lead];
    const members = group.length ? group : [lead];
    return { ...t, payment_method: jobPaymentMethod(members), cash_to_collect: cashToCollect(members) };
  });
}
