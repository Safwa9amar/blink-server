import { notifyAgentOfRequest } from "../../lib/blink-cash-requests";
import { scanLockCutoffIso, scanLockRemaining } from "../../lib/blink-cash-rules";
import { supabaseAdmin } from "../../lib/supabase";
import { cashWalletRole } from "../../lib/blink-cash-role";
import { requireRole } from "../../middleware/auth";
import { bearer, createRoute, errorResponses, IdParam, json, router } from "../../openapi";
import { setTransactionShopSchema, TransactionResponse, WalletFunctionError } from "../../validators/transactions";
import { operationAgent } from "../agents/shared";

const app = router();

// ─── Pick the agent shop of a pending agent operation (rider / customer / merchant) ───────
// The deposit QR is created before the rider picks a shop in the locator, so
// the pick is attached afterwards: the shop's owner becomes agent_id (the op
// lists for that agent) and the shop is used when that agent processes it.
const route = createRoute({
  method: "patch",
  path: "/{id}/shop",
  operationId: "setTransactionShop",
  tags: ["transactions"],
  security: bearer,
  middleware: [requireRole("rider", "customer", "merchant")] as const,
  request: { params: IdParam, body: { ...json(setTransactionShopSchema), required: true } },
  responses: {
    200: json(TransactionResponse),
    400: errorResponses[400],
    403: errorResponses[403],
    404: errorResponses[404],
    409: json(WalletFunctionError, "An agent is processing it (code agent_processing, with retry_after in seconds)"),
  },
});

app.openapi(route, async (c) => {
  const user = c.get("user");
  const walletRole = cashWalletRole(user.role);
  const { id: txId } = c.req.valid("param");
  const body = c.req.valid("json");

  const target = await operationAgent(undefined, body.shop_id);
  if ("error" in target) {
    return c.json({ error: target.error }, 400);
  }

  const { data: before } = await supabaseAdmin
    .from("transactions")
    .select("agent_id")
    .eq("id", txId)
    .eq("user_id", user.id)
    .eq("wallet_role", walletRole)
    .maybeSingle();

  const { data } = await supabaseAdmin
    .from("transactions")
    .update({ agent_id: target.agent_id, shop_id: target.shop_id })
    .eq("id", txId)
    .eq("user_id", user.id)
    .eq("wallet_role", walletRole)
    .eq("method", "agent")
    .eq("status", "pending") // only while no agent has processed it
    // …and not while one is handing over the cash (scanned in the last 5 minutes): in the
    // same statement, so a scan can't slip in between a check and the write.
    .or(`scanned_at.is.null,scanned_at.lte.${scanLockCutoffIso()}`)
    .select()
    .maybeSingle();

  if (!data) {
    const { data: now } = await supabaseAdmin
      .from("transactions")
      .select("status, method, scanned_at")
      .eq("id", txId)
      .eq("user_id", user.id)
      .eq("wallet_role", walletRole)
      .maybeSingle();
    const retryAfter = scanLockRemaining(now?.scanned_at);
    if (now?.status === "pending" && now.method === "agent" && retryAfter > 0) {
      return c.json(
        { error: "An agent is processing this request", code: "agent_processing" as const, retry_after: retryAfter },
        409
      );
    }
    return c.json({ error: "Transaction not found or already processed" }, 404);
  }

  // Tell the agent a rider is heading to their shop (only when it changed hands).
  if (data.agent_id && data.agent_id !== before?.agent_id) void notifyAgentOfRequest(data);

  return c.json({ transaction: data }, 200);
});

export default app;
