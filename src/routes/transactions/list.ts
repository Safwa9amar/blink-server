import { supabaseAdmin } from "../../lib/supabase";
import { expirePending } from "../../lib/wallet";
import { cashCallerRole, listScope } from "../../lib/blink-cash-role";
import { withRiders } from "../../lib/transactions";
import { bearer, createRoute, errorResponses, json, router } from "../../openapi";
import { listTransactionsSchema, TransactionListResponse } from "../../validators/transactions";

const app = router();

// ─── List transactions ───────────────────────────────────────────────
const route = createRoute({
  method: "get",
  path: "/",
  operationId: "listTransactions",
  tags: ["transactions"],
  security: bearer,
  request: { query: listTransactionsSchema },
  responses: { 200: json(TransactionListResponse), 400: errorResponses[400] },
});

app.openapi(route, async (c) => {
  const user = c.get("user");
  const query = c.req.valid("query");
  const { page, limit, type, status } = query;
  const offset = (page - 1) * limit;

  // Agents see transactions they processed; a rider / customer sees their own on the active
  // role's wallet only (an account that is both never lists one wallet's rows under the other
  // role). No other role has any: an account holding rider + merchant must not list its rider
  // rows while it's a merchant.
  const role = cashCallerRole(user, c.get("pos"));
  const scope = listScope(role);
  if (!scope) {
    return c.json({ transactions: [], pagination: { page, limit, total: 0 } }, 200);
  }

  // Lazy expiry (pg_cron is the primary): lapsed requests of this user don't list as pending.
  await expirePending(user.id);

  let q = supabaseAdmin
    .from("transactions")
    .select("*", { count: "exact" })
    .eq(scope.column, user.id)
    .order("created_at", { ascending: false })
    .range(offset, offset + limit - 1);

  if (scope.column === "user_id") q = q.eq("wallet_role", scope.walletRole);
  if (type) q = q.eq("type", type);
  if (status) q = q.eq("status", status);

  const { data, error, count } = await q;

  if (error) {
    return c.json({ error: error.message }, 400);
  }

  // Agents get the rider's / customer's identity embedded on each row.
  const transactions = role === "agent" ? await withRiders(data ?? []) : data ?? [];

  return c.json(
    {
      transactions,
      pagination: { page, limit, total: count ?? 0 },
    },
    200
  );
});

export default app;
