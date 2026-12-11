// What follows a canceled order, shared by PATCH /orders/{id}/status (staff and
// customer cancel) and the console's POST /orders/admin/{id}/cancel: the
// rider's open trip is closed, a courier / ride coupon goes back to the
// customer, and the rider on it is told. Extracted from update-status.ts
// unchanged in behaviour.
import { bundleMembers } from "../../lib/bundle";
import { releasesCoupon } from "../../lib/cash-jobs";
import { releaseCoupon } from "../../lib/coupons";
import { loadBundle } from "../../lib/dispatch";
import { createNotification } from "../../lib/notifications";
import { settleOrderPayment } from "../../lib/order-payments";
import { supabaseAdmin } from "../../lib/supabase";
import { orderRef } from "../merchant/shared";

type Copy = { title: string; description: string };
export type CanceledCopy = { en: Copy; fr: Copy; ar: Copy };

/** The order as read before the cancel write. */
export type CanceledOrderBefore = {
  id: string;
  type?: string | null;
  status: string;
  rider_id?: string | null;
  checkout_id?: string | null;
  coupon_id?: string | null;
};

/**
 * Side effects of a canceled order. `written` is the row the cancel wrote (a
 * rider may have accepted between the read and the write, so the rider is
 * taken from it). `reason` is only passed where the cancel reason decides the
 * coupon (a system `no_rider`); the customer / PATCH path passes none.
 */
export async function afterCancel(opts: {
  order: CanceledOrderBefore;
  written: { rider_id?: string | null };
  canceledBy: string;
  reason?: string | null;
  riderCopy?: (type: string | null | undefined, ref: string) => CanceledCopy;
}) {
  const { order, written, canceledBy } = opts;
  const orderId = order.id;

  // A Blink Cash order's reserved funds go back to the customer in full (idempotent, never throws).
  await settleOrderPayment(orderId, { status: "canceled" });

  // A canceled order closes the rider's open trip record (dispatch trips).
  // A checkout shares ONE trip across its stores: close it only once no store
  // is left, otherwise the rider still delivers (and is paid for) the rest.
  const tripOrderIds = order.checkout_id
    ? await loadBundle(order.checkout_id).then((rows) =>
        bundleMembers(rows).length ? [] : rows.map((r) => r.id as string)
      )
    : [orderId];
  if (tripOrderIds.length) {
    await supabaseAdmin
      .from("trips")
      .update({ status: "canceled", cancellation_reason: `canceled_by_${canceledBy}` })
      .in("order_id", tripOrderIds)
      .eq("status", "upcoming");
  }
  // A courier or ride the customer dropped while still searching never
  // happened: its coupon is theirs again (src/lib/cash-jobs.ts). Not if a
  // rider took it between the read and the cancel (it was under way).
  const sameRider = (written.rider_id ?? null) === (order.rider_id ?? null);
  if (sameRider && releasesCoupon(order, { by: canceledBy, reason: opts.reason, fromStatus: order.status })) {
    await releaseCoupon(order.coupon_id as string, orderId);
  }
  // The rider on it (or who booked it) is free again — say so instead of
  // letting their job vanish with a generic "trip ended". The rider as
  // written: one may have accepted between the read and the cancel.
  const riderId = (written.rider_id ?? order.rider_id) as string | null;
  if (riderId && !order.checkout_id) {
    const copy = (opts.riderCopy ?? riderCanceledCopy)(order.type, orderRef(orderId));
    await createNotification({
      userId: riderId,
      role: "rider",
      type: "order",
      ...copy.en,
      contentFr: copy.fr,
      contentAr: copy.ar,
    }).catch(() => null);
  }
}

/** What the rider on an order hears when the customer cancels it, in en / fr / ar. */
export function riderCanceledCopy(type: string | null | undefined, ref: string): CanceledCopy {
  if (type === "ride") {
    return {
      en: { title: "Ride canceled", description: `The passenger canceled ride ${ref}. You're free for a new job.` },
      fr: { title: "Course annulée", description: `Le client a annulé la course ${ref}. Vous êtes libre pour une nouvelle course.` },
      ar: { title: "تم إلغاء الرحلة", description: `ألغى الزبون الرحلة ${ref}. أنت متاح لطلب جديد.` },
    };
  }
  if (type === "courier") {
    return {
      en: { title: "Delivery canceled", description: `The customer canceled parcel delivery ${ref}. You're free for a new job.` },
      fr: {
        title: "Livraison annulée",
        description: `Le client a annulé la livraison de colis ${ref}. Vous êtes libre pour une nouvelle course.`,
      },
      ar: { title: "تم إلغاء التوصيل", description: `ألغى الزبون توصيل الطرد ${ref}. أنت متاح لطلب جديد.` },
    };
  }
  return {
    en: { title: "Order canceled", description: `The customer canceled order ${ref}. You're free for a new job.` },
    fr: { title: "Commande annulée", description: `Le client a annulé la commande ${ref}. Vous êtes libre pour une nouvelle course.` },
    ar: { title: "تم إلغاء الطلب", description: `ألغى الزبون الطلب ${ref}. أنت متاح لطلب جديد.` },
  };
}
