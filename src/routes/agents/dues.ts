// Agent Blink Cash dues: what the agent owes Blink for the operations they
// processed (see lib/agent-finance.ts) and PIN-confirmed dues payments.
import { computeAgentDues, resolveAgentRates, round2 } from "../../lib/agent-finance";
import { getPrice } from "../../lib/pricing";
import { agentCapacity } from "../../lib/blink-cash-rules";
import { agentLimitFor } from "../../lib/blink-cash-requests";
import { getBlinkCashSettings } from "../../lib/blink-cash-settings";
import { checkPin, pinFailureBody, verifyPin } from "../../lib/pin";
import { isUniqueViolation } from "../../lib/blink-cash-requests";
import { duesMinLimit, fitsAfterPending, isManualMethodAllowed, isTerminalDuesStatus, isValidDuesAmount, payableDues, pendingManualAmount, sameDuesRequest } from "../../lib/merchant-dues";
import { supabaseAdmin } from "../../lib/supabase";
import { gatewayFees, gatewayRefusal, paymentIdsByRef, PaymentStartError, pendingPaymentFor, startCheckout, toCheckout } from "../../lib/payments/service";
import { isGatewayMethod, type MethodId } from "../../lib/payments/core";
import { bearer, createRoute, ErrorSchema, errorResponses, json, router } from "../../openapi";
import {
  AgentDuesPayError,
  AgentDuesResponse,
  payAgentDuesSchema,
  PayAgentDuesResponse,
} from "../../validators/agents";
import { PinError } from "../../validators/transactions";

const app = router();

// ─── GET /dues ───────────────────────────────────────────────────────
app.openapi(
  createRoute({
    method: "get",
    path: "/dues",
    operationId: "getAgentDues",
    tags: ["agents"],
    security: bearer,
    responses: {
      200: json(AgentDuesResponse),
      401: errorResponses[401],
      403: errorResponses[403],
    },
  }),
  async (c) => {
    const user = c.get("user");
    const rates = await resolveAgentRates(user.id);
    const [dues, feeRate, limit, { data: payments }] = await Promise.all([
      computeAgentDues(user.id, rates),
      getPrice("dues_payment_fee_rate").then((p) => p.value.rate),
      getBlinkCashSettings().then((settings) => agentLimitFor(user.id, settings)),
      supabaseAdmin
        .from("agent_dues_payments")
        .select("*")
        .eq("agent_id", user.id)
        .order("created_at", { ascending: false })
        .limit(200),
    ]);
    const paymentIds = await paymentIdsByRef("agent_dues", (payments ?? []).map((p) => p.id));
    return c.json(
      {
        ...dues,
        platform_fee_rate: rates.platform,
        tax_rate: rates.tax,
        payment_fee_rate: feeRate,
        credit_limit: limit,
        capacity: agentCapacity(dues.total_dues, limit),
        payments: (payments ?? []).map((p) => ({ ...p, payment_id: paymentIds.get(p.id) ?? null })),
      },
      200
    );
  }
);

// ─── POST /dues/pay ──────────────────────────────────────────────────
// Overpaying is allowed — the surplus shows up as `credit` on GET /dues.
app.openapi(
  createRoute({
    method: "post",
    path: "/dues/pay",
    operationId: "payAgentDues",
    tags: ["agents"],
    security: bearer,
    request: { body: { ...json(payAgentDuesSchema), required: true } },
    responses: {
      200: json(PayAgentDuesResponse, "Replay: a request with this client_ref already exists; the first request's response"),
      201: json(PayAgentDuesResponse, "Created"),
      400: json(
        AgentDuesPayError,
        "Bad request. code: method_unavailable (unknown manual method / gateway off), online_min_amount (with limit), dues_min_amount (with limit), invalid_amount, or a PIN failure"
      ),
      401: errorResponses[401],
      403: json(PinError, "Wrong PIN, or pin_locked (with retry_after seconds)"),
      409: json(
        AgentDuesPayError,
        "code: payment_pending (manual requests awaiting finance already cover the dues): pending_amount, outstanding; or client_ref_conflict (the client_ref belongs to a different request: renew the key)"
      ),
      502: json(AgentDuesPayError, "code: gateway_error. Gateway methods: the provider could not create the checkout (nothing was charged)"),
    },
  }),
  async (c) => {
    const user = c.get("user");
    const body = c.req.valid("json");
    if (!isValidDuesAmount(body.amount)) return c.json({ error: "Invalid amount", code: "invalid_amount" }, 400);
    const gateway = isGatewayMethod(body.method);
    const refusal = gateway ? gatewayRefusal(body.method, user.id, body.amount) : null;
    if (refusal) return c.json(refusal, 400);

    // 403, not 401, for a wrong PIN: the app's 401 backstop signs the user out.
    const pin = await checkPin(user, body.pin);
    if (!pin.ok) {
      const f = pinFailureBody(pin);
      return f.status === 403 ? c.json(f.body, 403) : c.json(f.body, 400);
    }

    // A retry / double tap: answer with the first request's response (after the PIN).
    const replayOf = async (row: any) => {
      let checkout = null;
      let paymentId: string | null = null;
      if (isGatewayMethod(row.method)) {
        const open = row.status === "pending" ? await pendingPaymentFor("agent_dues", row.id) : null;
        checkout = open?.checkout_url ? toCheckout(open) : null;
        paymentId = open?.id ?? (await paymentIdsByRef("agent_dues", [row.id])).get(row.id) ?? null;
      }
      return { payment: { ...row, payment_id: paymentId }, checkout };
    };
    const findByRef = async () => {
      if (!body.client_ref) return null;
      const { data } = await supabaseAdmin
        .from("agent_dues_payments")
        .select("*")
        .eq("agent_id", user.id)
        .eq("client_ref", body.client_ref)
        .maybeSingle();
      return data ?? null;
    };
    // A request that ended (cancelled / rejected / failed / expired) is never replayed: it releases
    // its key and the retry runs as a NEW request. A pending gateway row whose checkout can't be
    // rebuilt is not a manual success either: 502 (and the key is released).
    const detachRef = async (id: string) => {
      const { error } = await supabaseAdmin.from("agent_dues_payments").update({ client_ref: null }).eq("id", id);
      if (error) console.error("[agent dues] could not detach client_ref", id, error.message);
    };
    const answerFromExisting = async (row: any) => {
      if (isTerminalDuesStatus(row.status)) {
        await detachRef(row.id);
        return null;
      }
      if (!sameDuesRequest(row, body, false)) {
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

    // Overpaying stays allowed (the surplus becomes credit), but manual requests still awaiting finance
    // are not in the dues yet: once any exist, a new request may not exceed what they leave unclaimed,
    // or confirming them all overpays. Gateway rows expire on their own (client_ref covers their double submit).
    const rates = await resolveAgentRates(user.id);
    const outstanding = (await computeAgentDues(user.id, rates)).total_dues;
    const { data: pendingRows, error: pendingError } = await supabaseAdmin
      .from("agent_dues_payments")
      .select("amount, method")
      .eq("agent_id", user.id)
      .eq("status", "pending");
    if (pendingError) return c.json({ error: pendingError.message }, 400);
    const pendingManual = pendingManualAmount(pendingRows ?? [], isGatewayMethod);
    if (pendingManual > 0 && !fitsAfterPending(body.amount, outstanding, pendingManual)) {
      return c.json({ error: "Pending payment requests already cover these dues", code: "payment_pending", pending_amount: pendingManual, outstanding }, 409);
    }

    // Minimum = min(1000, what can still be requested). An agent may prepay with nothing outstanding
    // (the surplus becomes credit): then nothing is "payable" and the flat 1000 minimum applies.
    const limit = duesMinLimit(payableDues(outstanding, pendingManual));
    if (body.amount < limit) {
      return c.json({ error: `The minimum payment is ${limit} DZD`, code: "dues_min_amount", limit }, 400);
    }

    const feeRate = (await getPrice("dues_payment_fee_rate")).value.rate;
    const amount = round2(body.amount);
    const { data, error } = await supabaseAdmin
      .from("agent_dues_payments")
      .insert({
        agent_id: user.id,
        amount,
        fees: gateway ? gatewayFees(body.method as MethodId, amount, round2(amount * feeRate)) : round2(amount * feeRate),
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

    if (!gateway) return c.json({ payment: { ...data, payment_id: null as string | null }, checkout: null }, 201);

    // The gateway charges what the pay summary shows: the amount paid plus the payment fee.
    try {
      const payment = await startCheckout({
        userId: user.id,
        purpose: "agent_dues",
        refId: data.id,
        amount: round2(Number(data.amount) + Number(data.fees)),
        method: body.method as "edahabia" | "cib" | "card",
        locale: body.locale,
        description: "Blink dues",
      });
      return c.json({ payment: { ...data, payment_id: payment.id as string }, checkout: toCheckout(payment) }, 201);
    } catch (e) {
      await supabaseAdmin.from("agent_dues_payments").update({ status: "cancelled", rejected_reason: "provider_error", client_ref: null }).eq("id", data.id);
      if (e instanceof PaymentStartError && e.code === "method_unavailable") {
        return c.json({ error: e.message, code: "method_unavailable" }, 400);
      }
      return c.json({ error: (e as Error).message, code: "gateway_error" }, 502);
    }
  }
);

export default app;
