import { cancelTransaction, walletError } from "../../lib/wallet";
import { cancelPayment, pendingPaymentFor } from "../../lib/payments/service";
import { supabaseAdmin } from "../../lib/supabase";
import { cashCallerRole, cashWalletRole } from "../../lib/blink-cash-role";
import { requireRole } from "../../middleware/auth";
import { bearer, createRoute, errorResponses, IdParam, json, router } from "../../openapi";
import { TransactionResponse, WalletFunctionError } from "../../validators/transactions";

const app = router();

// ─── Cancel a request (rider / customer / merchant, on the active role's own wallet) ───────────────────────────────────────
// The owner may cancel while it is pending (QR) or in review; a withdrawal's
// hold on the funds is released. Anything else answers 409 not_pending. While an
// agent is handing over the cash (the QR was scanned in the last 5 minutes) it
// answers 409 agent_processing + retry_after (seconds); blink_cash_cancel
// enforces that under the row lock.
const route = createRoute({
  method: "post",
  path: "/{id}/cancel",
  operationId: "cancelTransaction",
  tags: ["transactions"],
  security: bearer,
  middleware: [requireRole("rider", "customer", "merchant")] as const,
  request: { params: IdParam },
  responses: {
    200: json(TransactionResponse),
    403: errorResponses[403],
    404: errorResponses[404],
    409: json(WalletFunctionError, "Already processed (code not_pending), or an agent is processing it (code agent_processing, with retry_after in seconds)"),
  },
});

app.openapi(route, async (c) => {
  const user = c.get("user");
  const { id } = c.req.valid("param");

  const { data: tx } = await supabaseAdmin
    .from("transactions")
    .select("id, method")
    .eq("id", id)
    .eq("user_id", user.id)
    .eq("wallet_role", cashWalletRole(cashCallerRole(user, c.get("pos"))))
    .maybeSingle();
  if (!tx) return c.json({ error: "Transaction not found" }, 404);

  // An online deposit is cancelled through its payment, so the gateway checkout is closed too.
  if (tx.method === "online") {
    const payment = await pendingPaymentFor("wallet_topup", id);
    if (payment) {
      await cancelPayment(payment);
      const { data: after } = await supabaseAdmin.from("transactions").select("*").eq("id", id).single();
      if (after?.status !== "cancelled") {
        return c.json({ error: "Transaction not found or already processed", code: "not_pending" as const }, 409);
      }
      return c.json({ transaction: after as any }, 200);
    }
  }

  const { data, error } = await cancelTransaction(id, "rider", user.id, true);
  const known = walletError(error);
  if (known?.body.code === "agent_processing") {
    return c.json(
      { error: known.body.error, code: "agent_processing" as const, retry_after: known.body.retry_after ?? 0 },
      409
    );
  }
  if (known?.status === 409) return c.json({ error: known.body.error, code: "not_pending" as const }, 409);
  if (known?.status === 404 || !data) return c.json({ error: "Transaction not found" }, 404);
  return c.json({ transaction: data as any }, 200);
});

export default app;
