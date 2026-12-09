import { AGENT_ACCESS_MESSAGE, canAgentProcess } from "../../lib/agent-access";
import { expireIfLapsed } from "../../lib/blink-cash-requests";
import { isOwnTransaction, scanLockCutoffIso } from "../../lib/blink-cash-rules";
import { supabaseAdmin } from "../../lib/supabase";
import { withRider } from "../../lib/transactions";
import { requireRole } from "../../middleware/auth";
import { bearer, createRoute, errorResponses, json, router } from "../../openapi";
import { AgentAccessError, scanQrSchema, TransactionResponse, WalletFunctionError } from "../../validators/transactions";
import { processingShop } from "../agents/shared";

const app = router();

// ─── Scan QR (agent) ─────────────────────────────────────────────────
// Looks up the rider's pending operation from its QR, under the same rule as
// /process (canAgentProcess): an agent without an approved shop, or scanning
// an operation sent to another agent, gets a coded 403 and never sees it; so does
// an account scanning its own operation (own_transaction). A valid scan stamps
// scanned_at / scanned_by: for 5 minutes the rider can't cancel or re-point it.
const route = createRoute({
  method: "post",
  path: "/scan-qr",
  operationId: "scanQr",
  tags: ["transactions"],
  security: bearer,
  middleware: [requireRole("agent")] as const,
  request: { body: { ...json(scanQrSchema), required: true } },
  responses: {
    200: json(TransactionResponse),
    400: errorResponses[400],
    403: json(
      AgentAccessError,
      "Forbidden: code shop_not_approved | not_your_transaction | own_transaction (no code: not an agent)"
    ),
    404: errorResponses[404],
    410: json(WalletFunctionError, "The request expired (code expired)"),
  },
});

app.openapi(route, async (c) => {
  const user = c.get("user");
  const body = c.req.valid("json");

  let qrPayload: { pending_id?: unknown };
  try {
    qrPayload = JSON.parse(body.qr_data);
  } catch {
    return c.json({ error: "Invalid QR code" }, 400);
  }
  const pendingId = qrPayload?.pending_id;
  if (
    typeof pendingId !== "string" ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(pendingId)
  ) {
    return c.json({ error: "Invalid QR code" }, 400);
  }

  const { data, error } = await supabaseAdmin
    .from("transactions")
    .select("*")
    .eq("pending_id", pendingId)
    .maybeSingle();

  // Lazy expiry (pg_cron is the primary): a lapsed QR is never shown as payable.
  if (await expireIfLapsed(data)) {
    return c.json({ error: "This request has expired", code: "expired" as const }, 410);
  }
  if (error || !data || data.status !== "pending") {
    return c.json({ error: "No pending transaction found for this QR" }, 404);
  }

  if (isOwnTransaction(data, user.id)) {
    return c.json({ error: "You can't process your own operation", code: "own_transaction" as const }, 403);
  }

  // The shop /process will use (the app sends no shop choice): the rider's
  // pick when it is this agent's, else the agent's primary shop.
  const shop = await processingShop(user.id, undefined, data.shop_id);
  const access = canAgentProcess({ shop, tx: data, agentId: user.id });
  if (!access.ok) {
    return c.json({ error: AGENT_ACCESS_MESSAGE[access.code], code: access.code }, 403);
  }

  // Stamp the scan, but only when none is running: scanned_at null or older than the lock window.
  // The lock therefore runs once per window and can't be extended by re-scanning (a walk-in request
  // can be scanned by any approved agent). Still pending, so it can't touch an operation that just
  // completed / cancelled. A scan that doesn't stamp still returns the transaction.
  const { data: stamped, error: stampError } = await supabaseAdmin
    .from("transactions")
    .update({ scanned_at: new Date().toISOString(), scanned_by: user.id })
    .eq("id", data.id)
    .eq("status", "pending")
    .or(`scanned_at.is.null,scanned_at.lte.${scanLockCutoffIso()}`)
    .select("*")
    .maybeSingle();
  if (stampError) {
    // Never turn a stamping failure into a 404: the earlier read found it pending.
    console.error("[scan-qr] could not stamp the scan", data.id, stampError.message);
    return c.json({ transaction: await withRider(data) }, 200);
  }
  if (stamped) return c.json({ transaction: await withRider(stamped) }, 200);

  // Nothing stamped: a scan is already running (or the operation just left pending). Re-read to tell which.
  const { data: current } = await supabaseAdmin
    .from("transactions")
    .select("*")
    .eq("id", data.id)
    .eq("status", "pending")
    .maybeSingle();
  if (!current) return c.json({ error: "No pending transaction found for this QR" }, 404);
  return c.json({ transaction: await withRider(current) }, 200);
});

export default app;
