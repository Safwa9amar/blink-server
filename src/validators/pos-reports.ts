import { z } from "../openapi";
import { cancellationShape } from "./pos-sales";

export const posStatsQuery = z.object({
  from: z.string().optional().openapi({ description: "ISO instant, inclusive (omit = all time)" }),
  to: z.string().optional().openapi({ description: "ISO instant, inclusive" }),
  tz: z.string().optional().openapi({ description: "IANA zone used to bucket days (default Africa/Algiers)" }),
});

export const PosStats = z
  .object({
    total_revenue: z.number(),
    total_sales: z.number(),
    total_items_sold: z.number(),
    total_expenses: z.number(),
    total_profit: z.number(),
    sales_chart_data: z.array(z.object({ date: z.string(), total: z.number() })),
    top_products: z.array(z.object({ name: z.string(), quantity: z.number() })),
    total_suppliers: z.number(),
    total_purchase_orders: z.number(),
    total_po_cost: z.number(),
    top_suppliers: z.array(z.object({ name: z.string(), total: z.number() })),
    uncosted_units: z.number().openapi({ description: "Sold units without a buy price — profit excludes them" }),
    revenue_uncosted: z.number().openapi({ description: "Revenue of those units — profit excludes it" }),
  })
  .openapi("PosStats");

// ─── Sales history (read-only) ──────────────────────────────────────
export const posSalesHistoryQuery = z.object({
  date_from: z.string().optional(),
  date_to: z.string().optional(),
});

export const PosSalesHistoryItem = z
  .object({
    id: z.string(),
    product_id: z.string().nullable(),
    pack_id: z.string().nullable().optional().describe("Set on pack lines (product_id is null then)"),
    pack_items: z
      .array(z.object({ product_id: z.string().nullable(), name: z.string(), quantity: z.number(), free_qty: z.number() }))
      .nullable()
      .optional()
      .describe("Contents of ONE pack on pack lines"),
    product_title: z.string(),
    quantity: z.number(),
    price: z.number(),
    discount: z.number(),
    unit_cost: z.number().nullable(),
    unit: z.string().nullable().describe("Sale unit of the product (each|kg|…), null once the product was deleted"),
  })
  .openapi("PosSalesHistoryItem");
export const PosSalesHistorySale = z
  .object({
    id: z.string(),
    receipt_no: z.string(),
    sale_date: z.string(),
    total_amount: z.number(),
    discount: z.number(),
    payment_type: z.enum(["cash", "card", "credit"]),
    amount_paid: z.number(),
    due_date: z.string().nullable(),
    customer_id: z.string().nullable(),
    customer: z.object({ name: z.string(), phone: z.string().nullable() }).nullable(),
    staff_id: z.string().nullable(),
    cashier_name: z.string().nullable().describe("The staff member who rang it up; null = the owner"),
    ...cancellationShape,
    items: z.array(PosSalesHistoryItem),
  })
  .openapi("PosSalesHistorySale");
export const PosSalesHistoryResponse = z
  .object({
    sales: z.array(PosSalesHistorySale),
    store: z.object({ name: z.string(), logo: z.string().nullable(), phone: z.string().nullable() }),
    settings: z.record(z.string(), z.string()),
  })
  .openapi("PosSalesHistoryResponse");

// ─── AI report ──────────────────────────────────────────────────────
export const posAiReportBody = z
  .object({ language: z.enum(["en", "fr", "ar"]).default("en") })
  .openapi("PosAiReportBody");
export const PosAiReportResponse = z
  .object({ summary: z.string().describe("HTML fragment — sanitise before rendering") })
  .openapi("PosAiReportResponse");

export const PosReport = z
  .object({ id: z.string(), title: z.string(), content: z.string(), created_at: z.string() })
  .openapi("PosReport");
export const PosReportList = z.object({ reports: z.array(PosReport) }).openapi("PosReportList");
export const PosReportResponse = z.object({ report: PosReport }).openapi("PosReportResponse");
export const posSaveReportBody = z
  .object({ title: z.string().trim().min(1).max(200), content: z.string().min(1).max(200_000) })
  .openapi("PosSaveReportBody");

export const PosTodayStats = z
  .object({
    total_revenue: z.number(),
    total_sales: z.number(),
    total_items_sold: z.number(),
    total_profit: z.number().nullable().describe("null for cashiers (margins are not theirs to see)"),
  })
  .openapi("PosTodayStats");
export const posTodayQuery = z.object({ tz: z.string().optional() });
