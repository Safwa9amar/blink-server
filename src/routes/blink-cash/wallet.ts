import { blinkCashWallet } from "../../lib/dispatch";
import { cashWalletRole } from "../../lib/blink-cash-role";
import { requireRole } from "../../middleware/auth";
import { bearer, createRoute, errorResponses, json, router } from "../../openapi";
import { BlinkCashWalletResponse } from "../../validators/blink-cash-public";

const app = router();

// ─── GET /blink-cash/wallet — the balance of the active role's wallet ─
// A rider's is what GET /riders/wallet answers (ledger once backfilled, else derived from
// transactions / trips / challenges). A customer's is the customer ledger only: a customer who
// never used Blink Cash has no wallet row and reads zero; pending withdrawals (held) reduce
// `available` exactly like a rider's.
app.openapi(
  createRoute({
    method: "get",
    path: "/wallet",
    operationId: "getBlinkCashWallet",
    tags: ["blink-cash"],
    security: bearer,
    middleware: [requireRole("rider", "customer", "merchant")] as const,
    responses: { 200: json(BlinkCashWalletResponse), 401: errorResponses[401], 403: errorResponses[403] },
  }),
  async (c) => {
    const user = c.get("user");
    return c.json({ wallet: await blinkCashWallet(user.id, cashWalletRole(user.role)) }, 200);
  }
);

export default app;
