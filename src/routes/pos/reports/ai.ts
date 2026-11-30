import { buildProvider, getAiConfig } from "../../../lib/ai-settings";
import {
  buildReportDigest,
  buildReportSystemPrompt,
  buildReportUserMessage,
  cleanReportHtml,
  type ReportSale,
} from "../../../lib/pos-reports";
import { supabaseAdmin } from "../../../lib/supabase";
import { getPos, requirePosRole } from "../../../middleware/pos-auth";
import { bearer, createRoute, errorResponses, json, router } from "../../../openapi";
import { PosAiReportResponse, posAiReportBody } from "../../../validators/pos-reports";
import { REPORT_DAYS } from "./shared";

const app = router();
const AI_TIMEOUT_MS = 90_000;

// ─── POST /pos/reports/ai — generate the AI business report (not saved) ──
// Returns raw model HTML; the POS sanitises it and saves it via POST /pos/reports/history.
app.openapi(
  createRoute({
    method: "post",
    path: "/ai",
    operationId: "posGenerateAiReport",
    tags: ["pos"],
    security: bearer,
    middleware: [requirePosRole("manager", "repair")] as const,
    request: { body: { ...json(posAiReportBody), required: true } },
    responses: {
      200: json(PosAiReportResponse),
      400: errorResponses[400],
      401: errorResponses[401],
      403: errorResponses[403],
      404: json(errorResponses[404].content["application/json"].schema, "No data to report on"),
    },
  }),
  async (c) => {
    const { storeId } = getPos(c);
    const { language } = c.req.valid("json");
    const since = new Date(Date.now() - REPORT_DAYS * 24 * 3600 * 1000).toISOString();

    const [salesRes, expensesRes, posRes] = await Promise.all([
      supabaseAdmin
        .from("pos_sales")
        .select("sale_date, total_amount, discount, items:pos_sale_items(product_id, product_title, quantity, price, unit_cost)")
        .eq("store_id", storeId)
        .is("cancelled_at", null) // cancelled sales are not revenue
        .gte("sale_date", since)
        .order("sale_date", { ascending: false })
        .limit(5000),
      supabaseAdmin
        .from("pos_expenses")
        .select("description, amount, expense_date")
        .eq("store_id", storeId)
        .gte("expense_date", since)
        .order("expense_date", { ascending: false })
        .limit(1000),
      supabaseAdmin
        .from("pos_purchase_orders")
        .select("order_date, total_cost, status")
        .eq("store_id", storeId)
        .gte("order_date", since)
        .limit(1000),
    ]);
    const err = salesRes.error ?? expensesRes.error ?? posRes.error;
    if (err) return c.json({ error: err.message }, 400);

    const sales = (salesRes.data ?? []) as unknown as ReportSale[];
    const expenses = expensesRes.data ?? [];
    const purchaseOrders = posRes.data ?? [];
    if (!sales.length && !expenses.length && !purchaseOrders.length) {
      return c.json({ error: "No data available to generate a report.", code: "no_data" }, 404);
    }

    const productIds = [...new Set(sales.flatMap((s) => s.items.map((i) => i.product_id).filter((x): x is string => !!x)))];
    const stockByProduct = new Map<string, number>();
    if (productIds.length) {
      const { data } = await supabaseAdmin.from("store_products").select("id, stock").eq("store_id", storeId).in("id", productIds);
      for (const p of data ?? []) stockByProduct.set(p.id, Number(p.stock));
    }

    const digest = buildReportDigest({ days: REPORT_DAYS, sales, expenses, purchaseOrders, stockByProduct });
    try {
      const cfg = await getAiConfig();
      const res = await buildProvider(cfg).chat([{ role: "user", content: buildReportUserMessage(digest) }], {
        systemPrompt: buildReportSystemPrompt(language),
        model: cfg.model ?? undefined,
        temperature: Math.min(cfg.temperature, 0.5),
        // A full HTML report needs room; reasoning would eat the budget.
        maxTokens: Math.max(cfg.maxTokens, 2500),
        reasoning: false,
        timeoutMs: AI_TIMEOUT_MS,
        maxRetries: 0,
        logContext: { source: "pos-report", userId: c.get("userId"), userRole: "merchant" },
      });
      const summary = res.reasoningOnly ? "" : cleanReportHtml(res.content);
      if (!summary) return c.json({ error: "Blink AI could not produce a report. Try again.", code: "ai_empty" }, 400);
      return c.json({ summary }, 200);
    } catch (e) {
      console.error("[pos-report] AI error", (e as Error).message);
      return c.json({ error: "Blink AI is unavailable right now. Try again later.", code: "ai_unavailable" }, 400);
    }
  }
);

export default app;
