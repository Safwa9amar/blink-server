// The Chargily half of a Flexy order, with the money step (settle) injected so the rules
// are unit-tested without a database (flexy-dispatch.test.ts). The golden rule:
//   * Chargily REFUSED the request (a 4xx we understand) -> settle failed -> refund.
//   * We cannot tell (network error, timeout, 5xx, duplicate) -> settle `unknown`, NEVER refund,
//     reconcile later by asking Chargily.
// Voucher keys are money: they are passed to settle() only, never logged.
import { ChargilyProError, formatCreatedAt, type ChargilyProClient } from "./chargily-pro";
import { FLEXY_MESSAGES, merchantErrorCode, NOT_FOUND_GRACE_MS, toProviderPhone, verdictFromProvider, type FlexyErrorCode } from "./flexy";

export type SettleStatus = "pending" | "unknown" | "sent" | "failed" | "rejected" | "expired";

export type SettleArgs = {
  status: SettleStatus;
  provider_status?: string | null;
  payload?: Record<string, unknown> | null;
  voucher_serial?: string | null;
  voucher_key?: string | null;
  error_code?: string | null;
  error_message?: string | null;
};

export type SettleResult = { status: string; changed: boolean; refunded: boolean; conflict: boolean };
export type SettleFn = (orderId: string, args: SettleArgs) => Promise<SettleResult>;

export type DispatchOrder = {
  id: string;
  kind: "topup" | "voucher";
  operator: string | null;
  mode: string | null;
  phone: string | null; // local form 0XXXXXXXXX
  voucher_name: string | null;
  quantity: number;
  face_value: number;
  customer_name: string | null;
  created_at: string;
  /** Voucher only: Chargily's value label ("100 DA") to send back when buying. */
  value_label?: string;
};

export type DispatchConfig = {
  webhookUrl?: string | null;
  timeZone?: string;
  keepLeadingZero: boolean;
  now?: () => Date;
};

export type DispatchResult =
  | { outcome: "accepted" } //                  top-up queued at Chargily, waiting for sent / failed
  | { outcome: "sent" } //                      voucher delivered
  | { outcome: "refused"; code: FlexyErrorCode } // Chargily refused: refunded
  | { outcome: "unknown" }; //                  outcome unknown: NOT refunded

const refusal = (e: ChargilyProError) => {
  const code = merchantErrorCode(e.code);
  return { code, message: FLEXY_MESSAGES[code] };
};

async function settleUnknown(settle: SettleFn, id: string, e: unknown): Promise<DispatchResult> {
  const code = e instanceof ChargilyProError ? e.code : "unexpected";
  await settle(id, { status: "unknown", error_code: "provider_unknown", error_message: "Waiting for the provider to confirm.", payload: { reason: code } });
  return { outcome: "unknown" };
}

export async function dispatchTopup(order: DispatchOrder, client: Pick<ChargilyProClient, "createTopup">, settle: SettleFn, cfg: DispatchConfig): Promise<DispatchResult> {
  const national = (order.phone ?? "").replace(/^0/, "");
  try {
    await client.createTopup({
      request_number: order.id,
      customer_name: order.customer_name || "Customer",
      phone_number: toProviderPhone(national, cfg.keepLeadingZero),
      value: Math.round(order.face_value),
      operator: order.operator ?? "",
      mode: order.mode ?? "prepaid",
      ...(cfg.webhookUrl ? { webhook_url: cfg.webhookUrl } : {}),
      created_at: formatCreatedAt((cfg.now ?? (() => new Date()))(), cfg.timeZone),
    });
    return { outcome: "accepted" };
  } catch (e) {
    if (e instanceof ChargilyProError && e.outcome === "definitive") {
      const r = refusal(e);
      await settle(order.id, { status: "failed", provider_status: "refused", error_code: r.code, error_message: r.message, payload: { http_status: e.httpStatus, provider_code: e.code, provider_message: e.message } });
      return { outcome: "refused", code: r.code };
    }
    return settleUnknown(settle, order.id, e);
  }
}

export async function dispatchVoucher(order: DispatchOrder, client: Pick<ChargilyProClient, "buyVoucher">, settle: SettleFn): Promise<DispatchResult> {
  try {
    const r = await client.buyVoucher({
      quantity: order.quantity,
      voucher_name: order.voucher_name ?? "",
      // Chargily matches its own label ("100 DA"); fall back to the number.
      value: order.value_label ?? order.face_value / Math.max(order.quantity, 1),
      customer_name: order.customer_name || "Customer",
      request_number: order.id,
    });
    // A 201 without a key is not a delivery: do not mark it sent, do not refund.
    if (!r.voucher_key) return settleUnknown(settle, order.id, new Error("no key in response"));
    await settle(order.id, { status: "sent", provider_status: "sent", voucher_serial: r.voucher_serial, voucher_key: r.voucher_key });
    return { outcome: "sent" };
  } catch (e) {
    if (e instanceof ChargilyProError && e.outcome === "definitive") {
      const r = refusal(e);
      // 402 / 404 on a card = no inventory / not available.
      const code: FlexyErrorCode = e.code === "insufficient_provider_balance" || e.code === "not_found" ? "out_of_stock" : r.code;
      await settle(order.id, { status: "failed", provider_status: "refused", error_code: code, error_message: FLEXY_MESSAGES[code], payload: { http_status: e.httpStatus, provider_code: e.code, provider_message: e.message } });
      return { outcome: "refused", code };
    }
    return settleUnknown(settle, order.id, e);
  }
}

export type ReconcileResult = { checked: boolean; status?: string };

/** Ask Chargily where an open (pending / unknown) order stands. Never refunds on a doubt. */
export async function reconcileOrder(
  order: DispatchOrder,
  client: Pick<ChargilyProClient, "getTopup" | "getSoldVouchers">,
  settle: SettleFn,
  now: () => number = Date.now
): Promise<ReconcileResult> {
  try {
    if (order.kind === "topup") {
      let q;
      try {
        q = await client.getTopup(order.id);
      } catch (e) {
        // Chargily has never heard of this request_number: the call never landed. Only after a grace
        // period (an in-flight request can still be registering) is that a safe refund.
        if (e instanceof ChargilyProError && e.code === "not_found" && now() - Date.parse(order.created_at) >= NOT_FOUND_GRACE_MS) {
          const r = await settle(order.id, { status: "failed", provider_status: "not_found", error_code: "order_failed", error_message: FLEXY_MESSAGES.order_failed, payload: { reason: "request_not_found_at_provider" } });
          return { checked: true, status: r.status };
        }
        return { checked: false };
      }
      if (!q) return { checked: false };
      const verdict = verdictFromProvider(q.status);
      const r = await settle(order.id, { status: verdict, provider_status: q.status, payload: { queue_id: q.id ?? null } });
      return { checked: true, status: r.status };
    }
    const sold = await client.getSoldVouchers();
    const key = sold[order.id];
    if (key) {
      const r = await settle(order.id, { status: "sent", provider_status: "sent", voucher_key: key });
      return { checked: true, status: r.status };
    }
    return { checked: true }; // not sold (yet): stays as it is; a person resolves a lost card
  } catch {
    return { checked: false };
  }
}
