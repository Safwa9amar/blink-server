import { cashWalletRole } from "../../lib/blink-cash-role";
import { supabaseAdmin } from "../../lib/supabase";
import { requireRole } from "../../middleware/auth";
import { bearer, createRoute, errorResponses, json, router } from "../../openapi";
import { BlinkCashEntriesQuery, BlinkCashEntriesResponse } from "../../validators/blink-cash-public";

const app = router();

// ─── GET /blink-cash/entries — the ledger of the active role's wallet ─
// Newest first. Every entry of the wallet (deposits, withdrawals, trips, order payments / earnings…); the ones
// an order created carry `order` (id, type, store name) so the app can label them. A wallet that never
// transacted has no row and answers an empty list.
app.openapi(
  createRoute({
    method: "get",
    path: "/entries",
    operationId: "listBlinkCashEntries",
    tags: ["blink-cash"],
    security: bearer,
    middleware: [requireRole("rider", "customer", "merchant")] as const,
    request: { query: BlinkCashEntriesQuery },
    responses: { 200: json(BlinkCashEntriesResponse), 401: errorResponses[401], 403: errorResponses[403] },
  }),
  async (c) => {
    const user = c.get("user");
    const { limit, offset } = c.req.valid("query");
    const role = cashWalletRole(user.role);

    const { data: wallet, error: walletError } = await supabaseAdmin
      .from("blink_wallets")
      .select("id")
      .eq("user_id", user.id)
      .eq("role", role)
      .maybeSingle();
    if (walletError) throw new Error(`[blink-cash] wallet read failed: ${walletError.message}`);
    if (!wallet) return c.json({ entries: [], total: 0 }, 200);

    const { data, count, error } = await supabaseAdmin
      .from("blink_wallet_entries")
      .select("id, kind, amount, balance_after, created_at, ref_type, ref_id", { count: "exact" })
      .eq("wallet_id", wallet.id)
      .order("created_at", { ascending: false })
      .order("id", { ascending: false })
      .range(offset, offset + limit - 1);
    if (error) throw new Error(`[blink-cash] entries read failed: ${error.message}`);

    const rows = data ?? [];
    const orderIds = [...new Set(rows.filter((r) => r.ref_type === "order" && r.ref_id).map((r) => r.ref_id as string))];
    const { data: orders } = orderIds.length
      ? await supabaseAdmin.from("orders").select("id, type, store_name").in("id", orderIds)
      : { data: [] as { id: string; type: string; store_name: string }[] };
    const orderBy = new Map((orders ?? []).map((o) => [o.id as string, o]));

    return c.json(
      {
        entries: rows.map((r) => {
          const o = r.ref_type === "order" && r.ref_id ? orderBy.get(r.ref_id as string) : undefined;
          return {
            id: r.id as string,
            kind: r.kind as string,
            amount: Number(r.amount),
            balance_after: Number(r.balance_after),
            created_at: r.created_at as string,
            order: o ? { id: o.id, type: o.type as string, store_name: o.store_name as string } : null,
          };
        }),
        total: count ?? 0,
      },
      200
    );
  }
);

export default app;
