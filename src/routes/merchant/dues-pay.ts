import { checkPin, pinFailureBody } from "../../lib/pin";
import { isUniqueViolation } from "../../lib/blink-cash-requests";
import { getBlinkCashSettings } from "../../lib/blink-cash-settings";
import { duesMinLimit, fitsAfterPending, isManualMethodAllowed, isTerminalDuesStatus, isValidDuesAmount, payableDues, pendingManualAmount, sameDuesRequest } from "../../lib/merchant-dues";
import { supabaseAdmin } from "../../lib/supabase";
import { gatewayFees, gatewayRefusal, paymentIdsByRef, PaymentStartError, pendingPaymentFor, startCheckout, toCheckout } from "../../lib/payments/service";
import { isGatewayMethod, type MethodId } from "../../lib/payments/core";
import { bearer, createRoute, ErrorSchema, errorResponses, json, router } from "../../openapi";
import { DuesPayError, payDuesSchema, PayDuesResponse } from "../../validators/merchant";
import { PinError } from "../../validators/transactions";
import { computeDues } from "./dues-shared";
import { getPrice } from "../../lib/pricing";
import { round2 } from "./shared";

const app = router();

// ─── Merchant: pay dues (PIN-confirmed) ──────────────────────────────
const route = createRoute({
  method: "post",
  path: "/dues/pay",
  operationId: "payMerchantDues",
  tags: ["merchant"],
  security: bearer,
  request: { body: { ...json(payDuesSchema), required: true } },
  responses: {
    200: json(PayDuesResponse, "Replay: a request with this client_ref already exists; the first request's response"),
    201: json(PayDuesResponse, "Created"),
    400: json(
      DuesPayError,
      "Bad request. code: method_unavailable (unknown manual method / gateway off), online_min_amount (with limit), dues_min_amount (with limit), exceeds_outstanding, invalid_amount, or a PIN failure"
    ),
    401: errorResponses[401],
    403: json(PinError, "Wrong PIN, or pin_locked (with retry_after seconds)"),
    404: json(DuesPayError, "code: store_not_found"),
    409: json(
      DuesPayError,
      "code: payment_pending (manual requests awaiting finance already cover the dues): pending_amount, outstanding; or client_ref_conflict (the client_ref belongs to a different request: renew the key)"
    ),
    502: json(DuesPayError, "code: gateway_error. Gateway methods: the provider could not create the checkout (nothing was charged)"),
  },
});

app.openapi(route, async (c) => {
  const user = c.get("user");
  const body = c.req.valid("json");

  if (!isValidDuesAmount(body.amount)) return c.json({ error: "Invalid amount", code: "invalid_amount" }, 400);

  const gateway = isGatewayMethod(body.method);
  const refusal = gateway ? gatewayRefusal(body.method, user.id, body.amount) : null;
  if (refusal) return c.json(refusal, 400);

  const pin = await checkPin(user, body.pin);
  if (!pin.ok) {
    const f = pinFailureBody(pin);
    return f.status === 403 ? c.json(f.body, 403) : c.json(f.body, 400);
  }

  const dues = await computeDues(user.id);

  // A retry / double tap: answer with the first request's response (after the PIN, so a replay proves it too).
  const replayOf = async (row: any) => {
    let checkout = null;
    let paymentId: string | null = null;
    if (isGatewayMethod(row.method)) {
      const open = row.status === "pending" ? await pendingPaymentFor("merchant_dues", row.id) : null;
      checkout = open?.checkout_url ? toCheckout(open) : null;
      paymentId = open?.id ?? (await paymentIdsByRef("merchant_dues", [row.id])).get(row.id) ?? null;
    }
    return {
      payment: { ...row, store_name: row.store_id ? dues.names.get(row.store_id) ?? null : null, payment_id: paymentId },
      checkout,
    };
  };
  const findByRef = async () => {
    if (!body.client_ref) return null;
    const { data } = await supabaseAdmin
      .from("merchant_dues_payments")
      .select("*")
      .eq("merchant_id", user.id)
      .eq("client_ref", body.client_ref)
      .maybeSingle();
    return data ?? null;
  };
  // A request that ended (cancelled / rejected / failed / expired) is never replayed: it releases
  // its key and the retry runs as a NEW request. A pending gateway row whose checkout can't be
  // rebuilt is not a manual success either: 502 (and the key is released).
  const detachRef = async (id: string) => {
    const { error } = await supabaseAdmin.from("merchant_dues_payments").update({ client_ref: null }).eq("id", id);
    if (error) console.error("[dues] could not detach client_ref", id, error.message);
  };
  const answerFromExisting = async (row: any) => {
    if (isTerminalDuesStatus(row.status)) {
      await detachRef(row.id);
      return null;
    }
    if (!sameDuesRequest(row, body, true)) {
      return c.json({ error: "This client_ref belongs to a different request", code: "client_ref_conflict" }, 409);
    }
    const replay = await replayOf(row);
    if (isGatewayMethod(row.method) && row.status === "pending" && !replay.checkout) {
      await detachRef(row.id);
      return c.json({ error: "The payment checkout is no longer available", code: "gateway_error" }, 502);
    }
    return c.json(replay, 200);
  };
  const first = await findByRef();
  if (first) {
    const answer = await answerFromExisting(first);
    if (answer) return answer;
  }

  // A manual method must be one finance configured (blink-cash settings dues_payment_methods).
  if (!gateway) {
    const settings = await getBlinkCashSettings();
    if (!isManualMethodAllowed(settings.dues_payment_methods, body.method)) {
      return c.json({ error: "This payment method is not available", code: "method_unavailable" }, 400);
    }
  }

  const outstanding = body.store_id
    ? dues.stores.find((s) => s.store_id === body.store_id)?.dues_payable
    : dues.total_dues;
  if (outstanding === undefined) return c.json({ error: "Store not found", code: "store_not_found" }, 404);
  if (body.amount > outstanding + 0.01) {
    return c.json({ error: "Amount exceeds outstanding dues", code: "exceeds_outstanding" }, 400);
  }

  // Manual requests wait for finance and are not in the dues yet: count them, or the same dues can be
  // requested again and again and the merchant overpays once finance confirms them all. A store-scoped
  // request counts that store's pending rows plus account-wide ones (store_id null), mirroring how
  // `outstanding` is scoped; an account-wide request counts every pending row. Gateway rows expire on
  // their own (client_ref covers their double submit), so they are not counted.
  const { data: pendingRows, error: pendingError } = await supabaseAdmin
    .from("merchant_dues_payments")
    .select("amount, method, store_id")
    .eq("merchant_id", user.id)
    .eq("status", "pending");
  if (pendingError) return c.json({ error: pendingError.message }, 400);
  const pendingManual = pendingManualAmount(pendingRows ?? [], isGatewayMethod, body.store_id);
  if (!fitsAfterPending(body.amount, outstanding, pendingManual)) {
    return c.json({ error: "Pending payment requests already cover these dues", code: "payment_pending", pending_amount: pendingManual, outstanding }, 409);
  }

  // Nothing left to request: the pending requests cover it (checked above), or nothing is owed.
  const payable = payableDues(outstanding, pendingManual);
  if (payable <= 0) {
    return pendingManual > 0
      ? c.json({ error: "Pending payment requests already cover these dues", code: "payment_pending", pending_amount: pendingManual, outstanding }, 409)
      : c.json({ error: "Amount exceeds outstanding dues", code: "exceeds_outstanding" }, 400);
  }
  const limit = duesMinLimit(payable);
  if (body.amount < limit) {
    return c.json({ error: `The minimum payment is ${limit} DZD`, code: "dues_min_amount", limit }, 400);
  }

  const amount = round2(body.amount);
  const feeRate = (await getPrice("dues_payment_fee_rate")).value.rate;
  const { data, error } = await supabaseAdmin
    .from("merchant_dues_payments")
    .insert({
      merchant_id: user.id,
      store_id: body.store_id ?? null,
      amount,
      // The merchant pay summary shows only the amount, so a gateway charge carries no
      // payment fee beyond rounding a centime total up to the whole dinar Chargily takes.
      fees: gateway ? gatewayFees(body.method as MethodId, amount, 0) : round2(amount * feeRate),
      method: body.method,
      // A manual method has no proof the money arrived: it waits as pending (not
      // counted in dues) until finance confirms it. A gateway method waits for the
      // gateway, which completes the row (lib/payments/service.ts).
      status: "pending",
      client_ref: body.client_ref ?? null,
    })
    .select()
    .single();

  if (isUniqueViolation(error)) {
    // Lost a client_ref race: the other request is the answer.
    const winner = await findByRef();
    if (winner) {
      const answer = await answerFromExisting(winner);
      if (answer) return answer;
    }
  }
  if (error || !data) return c.json({ error: error?.message ?? "Payment failed" }, 400);

  const view = {
    ...data,
    store_name: data.store_id ? dues.names.get(data.store_id) ?? null : null,
    payment_id: null as string | null,
  };
  if (!gateway) return c.json({ payment: view, checkout: null }, 201);

  try {
    const payment = await startCheckout({
      userId: user.id,
      purpose: "merchant_dues",
      refId: data.id,
      amount: Number(data.amount) + Number(data.fees),
      method: body.method as "edahabia" | "cib" | "card",
      locale: body.locale,
      description: "Blink dues",
      // A till (POS token) pays from the POS web app: the gateway return goes back there (payments/public.ts).
      metadata: c.get("pos") ? { surface: "pos" } : undefined,
    });
    return c.json({ payment: { ...view, payment_id: payment.id as string }, checkout: toCheckout(payment) }, 201);
  } catch (e) {
    await supabaseAdmin.from("merchant_dues_payments").update({ status: "cancelled", rejected_reason: "provider_error", client_ref: null }).eq("id", data.id);
    if (e instanceof PaymentStartError && e.code === "method_unavailable") {
      return c.json({ error: e.message, code: "method_unavailable" }, 400);
    }
    return c.json({ error: (e as Error).message, code: "gateway_error" }, 502);
  }
});

export default app;
