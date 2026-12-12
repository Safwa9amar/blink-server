import { quoteBlinkCashFee } from "../../lib/pricing/fees";
import { algiersDayStartIso, algiersMonthStartIso, expiresAtFor, isTerminalCashStatus, sameCashRequest } from "../../lib/blink-cash-rules";
import { detachClientRef, findByClientRef, isUniqueViolation, limitBreach, notifyAgentOfRequest } from "../../lib/blink-cash-requests";
import { getBlinkCashSettings } from "../../lib/blink-cash-settings";
import { checkPin, pinFailureBody } from "../../lib/pin";
import { createWithdrawal, expirePending, ledgerWallet, walletError } from "../../lib/wallet";
import { backfillRider } from "../../lib/wallet-backfill";
import { cashCallerRole, cashWalletRole } from "../../lib/blink-cash-role";
import { requireRole } from "../../middleware/auth";
import { bearer, createRoute, json, router } from "../../openapi";
import { CashRequestError, createWithdrawalSchema, PinError, TransactionResponse } from "../../validators/transactions";
import { operationAgent } from "../agents/shared";
import { randomUUID } from "crypto";

const app = router();

// ─── Create withdrawal (rider / customer / merchant: the wallet of the active role) ──────────────────────────────────────
// The request and a hold on the funds are created together
// (blink_cash_create_withdrawal), so the same money can't be promised twice;
// cancel / expiry release it. The PIN is required when
// blink_cash_settings.require_pin_for_withdrawal is on. Electronic ones (only
// when electronic_enabled) wait in `review` with the rider's payout account.
const route = createRoute({
  method: "post",
  path: "/withdrawal",
  operationId: "createWithdrawal",
  tags: ["transactions"],
  security: bearer,
  middleware: [requireRole("rider", "customer", "merchant")] as const,
  request: { body: { ...json(createWithdrawalSchema), required: true } },
  responses: {
    200: json(TransactionResponse, "Replay of an earlier request with the same client_ref"),
    201: json(TransactionResponse, "Created"),
    400: json(CashRequestError, "Bad request, or a limit / balance rule (code)"),
    403: json(PinError, "Wrong or locked PIN (pin_locked), or a frozen wallet"),
    409: json(CashRequestError, "code: client_ref_conflict (the client_ref belongs to a different live request: renew the key and submit again)"),
  },
});

app.openapi(route, async (c) => {
  const user = c.get("user");
  const walletRole = cashWalletRole(cashCallerRole(user, c.get("pos")));
  const body = c.req.valid("json");
  const settings = await getBlinkCashSettings();

  // A request that ended (cancelled / reversed / ...) is never the answer: it releases its key and
  // this one runs as a NEW request. A live row for a DIFFERENT request is a conflict (409).
  const answerFromExisting = async (row: NonNullable<Awaited<ReturnType<typeof findByClientRef>>>) => {
    if (isTerminalCashStatus(row.status)) {
      await detachClientRef(row.id);
      return null;
    }
    if (!sameCashRequest(row, body)) {
      return c.json({ error: "This client_ref belongs to a different request", code: "client_ref_conflict" as const }, 409);
    }
    return c.json({ transaction: row }, 200);
  };
  const replay = await findByClientRef(user.id, walletRole, body.client_ref);
  if (replay) {
    const answer = await answerFromExisting(replay);
    if (answer) return answer;
  }

  const electronic = body.method === "electronic";
  if (electronic && !settings.electronic_enabled) {
    return c.json(
      { error: "Electronic withdrawals are not available yet. Please use a Blink Cash agent.", code: "electronic_unavailable" as const },
      400
    );
  }
  if (electronic && !body.payout_account) {
    return c.json({ error: "A payout account is required", code: "payout_account_required" as const }, 400);
  }

  if (settings.require_pin_for_withdrawal && !body.pin) {
    return c.json({ error: "Your PIN is required to withdraw", code: "pin_required" as const }, 400);
  }
  if (body.pin) {
    const pin = await checkPin(user, body.pin);
    if (!pin.ok) {
      const f = pinFailureBody(pin);
      return f.status === 403 ? c.json(f.body, 403) : c.json(f.body, 400);
    }
  }

  await expirePending(user.id);
  // Fast, friendly pre-check; createWithdrawal re-checks daily / monthly under the wallet lock.
  const breach = await limitBreach(user.id, walletRole, "withdrawal", body.amount, settings);
  if (breach) {
    return c.json({ error: "Amount outside your Blink Cash limits", code: breach.code, limit: breach.limit, used: breach.used }, 400);
  }

  const target = electronic
    ? { agent_id: null, shop_id: null }
    : await operationAgent(body.agent_id, body.shop_id);
  if ("error" in target) {
    return c.json({ error: target.error }, 400);
  }

  // The hold needs the ledger: bring a rider who wasn't backfilled yet onto it
  // (same result as the staff backfill). A customer wallet has no derived history: its ledger starts
  // empty and createWithdrawal creates / locks the wallet row itself.
  if (walletRole === "rider" && !(await ledgerWallet(user.id))) {
    try {
      await backfillRider(user.id);
    } catch (e) {
      console.error("[blink-cash] lazy backfill failed", (e as Error).message);
      return c.json({ error: "Service unavailable, please retry" }, 400);
    }
  }

  // The fee is Pricing & Fees' blink_cash_fee_rate (what the app quoted the
  // rider); the ledger function holds the amount and sets total = amount - fee.
  const { fees, fee_rate } = await quoteBlinkCashFee({ type: "withdrawal", amount: body.amount, riderId: user.id });
  const { data, error } = await createWithdrawal({
    userId: user.id,
    amount: body.amount,
    fees,
    method: body.method,
    agentId: target.agent_id,
    shopId: target.shop_id,
    status: electronic ? "review" : "pending",
    expiresAt: electronic ? null : expiresAtFor(settings.pending_expiry_minutes),
    clientRef: body.client_ref ?? null,
    payoutAccount: electronic ? (body.payout_account ?? null) : null,
    pendingId: electronic ? null : randomUUID(),
    feeRate: fee_rate,
    walletRole,
    usage: {
      dayStart: algiersDayStartIso(),
      monthStart: algiersMonthStartIso(),
      dailyLimit: settings.daily_withdrawal_limit,
      monthlyLimit: settings.monthly_withdrawal_limit,
    },
  });

  if (isUniqueViolation(error)) {
    const winner = await findByClientRef(user.id, walletRole, body.client_ref);
    if (winner) {
      const answer = await answerFromExisting(winner);
      if (answer) return answer;
    }
  }
  const known = walletError(error);
  if (known) {
    if (known.status === 403) return c.json({ error: known.body.error, code: "wallet_frozen" as const }, 403);
    const b = known.body;
    return c.json(
      {
        error: b.error,
        code: b.code as "insufficient_funds" | "invalid_amount" | "limit_daily" | "limit_monthly",
        ...(b.limit !== undefined ? { limit: b.limit } : {}),
        ...(b.used !== undefined ? { used: b.used } : {}),
      },
      400
    );
  }
  if (error || !data) {
    return c.json({ error: error?.message ?? "Could not create the withdrawal" }, 400);
  }

  void notifyAgentOfRequest(data);
  return c.json({ transaction: data as any }, 201);
});

export default app;
