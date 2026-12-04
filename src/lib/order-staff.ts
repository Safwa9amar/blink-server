// Staff (console) actions on an order, kept pure so they're unit-testable
// without a database (see order-staff.test.ts). Routes: src/routes/orders/admin-*.ts.
// The compensation cap is re-checked under a row lock by the SQL function
// admin_compensate_order (migration 20261202180000_order_staff_actions.sql);
// the rules below must stay in step with it.

type Row = Record<string, any>;

/** Orders that can no longer change: nothing to cancel, only a compensation. */
export const FINAL_STATUSES = ["delivered", "canceled", "merchant_rejected"] as const;
export const isFinalStatus = (status: string | null | undefined) =>
  (FINAL_STATUSES as readonly string[]).includes(status ?? "");

// ─── Cancel ──────────────────────────────────────────────────────────
export const STAFF_CANCEL_REASONS = ["no_rider", "store_unavailable", "customer_request", "fraud", "other"] as const;
export type StaffCancelReason = (typeof STAFF_CANCEL_REASONS)[number];

/**
 * orders.cancel_reason written for a staff cancel. The customer app translates
 * the column through `courier.cancel_reasons.*` (store, courier) and the ride
 * keys, which both contain `no_rider`, `changed_mind` and `other` — so the
 * staff reasons map onto those (the exact reason stays in order_staff_actions).
 */
export function customerCancelReason(reason: StaffCancelReason): "no_rider" | "changed_mind" | "other" {
  if (reason === "no_rider") return "no_rider";
  if (reason === "customer_request") return "changed_mind";
  return "other";
}

/** What the customer hears when staff cancel their order, in en / fr / ar. */
export function customerCanceledCopy(ref: string) {
  return {
    en: { title: "Order canceled", description: `Blink support canceled order ${ref}. Contact support if you have questions.` },
    fr: {
      title: "Commande annulée",
      description: `Le support Blink a annulé la commande ${ref}. Contactez le support pour toute question.`,
    },
    ar: { title: "تم إلغاء الطلب", description: `ألغى دعم Blink الطلب ${ref}. تواصل مع الدعم لأي استفسار.` },
  };
}

/** What the rider on an order hears when staff cancel it. */
export function riderStaffCanceledCopy(ref: string) {
  return {
    en: { title: "Order canceled", description: `Blink support canceled order ${ref}. You're free for a new job.` },
    fr: {
      title: "Commande annulée",
      description: `Le support Blink a annulé la commande ${ref}. Vous êtes libre pour une nouvelle course.`,
    },
    ar: { title: "تم إلغاء الطلب", description: `ألغى دعم Blink الطلب ${ref}. أنت متاح لطلب جديد.` },
  };
}

// ─── Offer ───────────────────────────────────────────────────────────
export type OfferBlock = { status: 400 | 409; code: string; error: string };

/**
 * Whether a request to a rider can be sent for this order now (the staff twin
 * of POST /merchant/orders/{id}/assign, mode blink). Store orders need the
 * store's accept; courier / ride / shopper orders wait in `searching`.
 * null = go ahead.
 */
export function offerBlock(o: Row): OfferBlock | null {
  if (o.checkout_id) {
    return { status: 400, code: "checkout", error: "Multi-store orders are assigned to one Blink rider automatically" };
  }
  if (o.rider_id || o.store_driver_id) {
    return { status: 400, code: "has_rider", error: "Order already has a rider" };
  }
  if (o.type === "merchant") {
    if (!["accepted", "ready"].includes(o.merchant_status ?? "")) {
      return { status: 400, code: "not_offerable", error: "The store must accept the order before a rider is asked" };
    }
    if (!["processing", "searching"].includes(o.status)) {
      return { status: 400, code: "not_offerable", error: "Order already has a rider" };
    }
    return null;
  }
  if (o.status !== "searching") {
    return { status: 400, code: "not_offerable", error: "Only an order searching for a rider can be offered" };
  }
  return null;
}

/** Copy of the push the requested rider receives. */
export function staffOfferCopy(store: string, ref: string) {
  return {
    en: { title: "Delivery request", description: `Blink asks you to deliver order ${ref} from ${store}. Open Blink to accept.` },
    fr: {
      title: "Demande de livraison",
      description: `Blink vous demande de livrer la commande ${ref} de ${store}. Ouvrez Blink pour accepter.`,
    },
    ar: { title: "طلب توصيل", description: `يطلب منك Blink توصيل الطلب ${ref} من ${store}. افتح Blink للقبول.` },
  };
}

// ─── Status ──────────────────────────────────────────────────────────
const STORE_CHAIN = ["heading_to_store", "preparation", "pickup", "on_the_way"] as const;
const PARCEL_CHAIN = ["heading_to_store", "pickup", "on_the_way"] as const;

/**
 * Statuses staff may move this order to by hand (the correction of an order
 * the rider app left behind). One step along the delivery chain, either way,
 * only while a rider / driver holds the order.
 *
 * Never `delivered`: it is reached only by the rider's advance (trip
 * completed, Blink Cash commission, referral), which a staff write can't
 * replay — and never `canceled` (its own endpoint). Rides can only step back:
 * "arrived" starts the passenger's waiting clock (ride.arrived_at) and is the
 * rider's. A multi-store checkout moves as one job (the rider's advance), so
 * none of its members is moved by hand.
 */
export function allowedStaffTransitions(o: Row): string[] {
  if (isFinalStatus(o.status) || o.checkout_id) return [];
  if (!o.rider_id && !o.store_driver_id) return [];
  const chain: readonly string[] = o.type === "merchant" || o.type === "shopper" ? STORE_CHAIN : PARCEL_CHAIN;
  const i = chain.indexOf(o.status);
  if (i < 0) return [];
  const prev = chain[i - 1];
  const next = chain[i + 1];
  const out: string[] = [];
  if (prev) out.push(prev);
  if (next && o.type !== "ride") out.push(next);
  return out;
}

// ─── Compensation ────────────────────────────────────────────────────
export const COMPENSATION_KINDS = ["full", "items", "delivery_fee", "custom"] as const;
export type CompensationKind = (typeof COMPENSATION_KINDS)[number];

/** A canceled / rejected order is compensated up to this much in total. */
export const CANCELED_COMPENSATION_CAP = 500;
/** Above this a compensation needs a super_admin. */
export const SUPER_ADMIN_THRESHOLD = 5000;
export const COMPENSATION_VALID_DAYS = 60;

const num = (v: unknown) => {
  const n = Number(v ?? 0);
  return Number.isFinite(n) ? n : 0;
};
const cents = (n: number) => Math.round(n * 100) / 100;

/** Compensation exists only once the order is over. */
export const canCompensate = (status: string | null | undefined) => isFinalStatus(status);

/**
 * The most a final order can be compensated in total (all coupons together):
 * its total when delivered, CANCELED_COMPENSATION_CAP when canceled / rejected.
 * null when the order isn't final.
 */
export function compensationCap(o: Row): number | null {
  if (o.status === "delivered") return cents(Math.max(0, num(o.total)));
  if (o.status === "canceled" || o.status === "merchant_rejected") return CANCELED_COMPENSATION_CAP;
  return null;
}

export type CompensationInput = {
  kind: CompensationKind;
  item_indexes?: number[];
  amount?: number;
};

export type CompensationError = { code: "invalid_items" | "invalid_amount" | "nothing_to_compensate"; error: string };

/**
 * The amount of a compensation, computed from the order's own lines — the
 * client never sends a total (only `custom` carries an amount, which the cap
 * still bounds). `items` sums the chosen lines (unit_price × quantity).
 */
export function compensationAmount(o: Row, input: CompensationInput): { ok: true; amount: number } | ({ ok: false } & CompensationError) {
  const bad = (code: CompensationError["code"], error: string) => ({ ok: false as const, code, error });
  let amount = 0;
  switch (input.kind) {
    case "full":
      amount = num(o.total);
      break;
    case "delivery_fee":
      amount = num(o.delivery_fee);
      break;
    case "items": {
      const items: Row[] = Array.isArray(o.items) ? o.items : [];
      const idx = input.item_indexes ?? [];
      if (!idx.length || new Set(idx).size !== idx.length || idx.some((i) => !Number.isInteger(i) || i < 0 || i >= items.length)) {
        return bad("invalid_items", "Choose existing order lines, each once");
      }
      amount = idx.reduce((sum, i) => sum + num(items[i].unit_price) * num(items[i].quantity), 0);
      break;
    }
    case "custom":
      if (input.amount === undefined || !Number.isFinite(input.amount) || input.amount <= 0) {
        return bad("invalid_amount", "A custom compensation needs an amount above 0");
      }
      if (Math.abs(input.amount * 100 - Math.round(input.amount * 100)) > 1e-6) {
        return bad("invalid_amount", "At most 2 decimals");
      }
      amount = input.amount;
      break;
  }
  amount = cents(amount);
  if (!(amount > 0)) return bad("nothing_to_compensate", "Nothing to compensate on this order");
  return { ok: true, amount };
}

/** Role rule: above SUPER_ADMIN_THRESHOLD only a super_admin. */
export const needsSuperAdmin = (amount: number) => amount > SUPER_ADMIN_THRESHOLD;

/** Whether `amount` fits under the cap after `already` of earlier compensations. */
export function withinCap(o: Row, already: number, amount: number): { ok: true } | { ok: false; remaining: number } {
  const cap = compensationCap(o);
  const remaining = cap === null ? 0 : Math.max(0, cents(cap - already));
  return cap !== null && cents(already + amount) <= cap ? { ok: true } : { ok: false, remaining };
}

/** What the customer hears about their compensation coupon, in en / fr / ar. */
export function compensationCopy(ref: string, amount: number, code: string) {
  const a = `${amount} Da`;
  return {
    en: { title: "A gift from Blink", description: `Sorry about order ${ref}. We added a ${a} coupon (${code}) to your coupons.` },
    fr: {
      title: "Un geste de Blink",
      description: `Désolé pour la commande ${ref}. Nous avons ajouté un coupon de ${a} (${code}) à vos coupons.`,
    },
    ar: { title: "هدية من Blink", description: `نعتذر عن الطلب ${ref}. أضفنا قسيمة بقيمة ${a} (${code}) إلى قسائمك.` },
  };
}

/** Average rating from rated orders (null when there are none). */
export function averageRating(values: (number | null | undefined)[]): number | null {
  const v = values.filter((x): x is number => typeof x === "number" && Number.isFinite(x));
  return v.length ? Math.round((v.reduce((a, b) => a + b, 0) / v.length) * 10) / 10 : null;
}
