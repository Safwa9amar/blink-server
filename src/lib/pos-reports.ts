// Blink POS reports — pure rules (no I/O): the AI business-report prompt + data digest,
// reply cleanup, and date-range parsing. Ported from safwanPos
// src/app/reports/actions.ts + src/ai/flows/sales-reporting-tool.ts.

const round2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;

export const REPORT_LANGUAGES = ["en", "fr", "ar"] as const;
export type ReportLanguage = (typeof REPORT_LANGUAGES)[number];

const LANGUAGE_NAMES: Record<ReportLanguage, string> = { en: "English", fr: "French", ar: "Arabic" };
export const reportLanguageName = (lang: ReportLanguage) => LANGUAGE_NAMES[lang];

export interface ReportSale {
  sale_date: string;
  total_amount: number;
  discount: number;
  items: { product_id: string | null; product_title: string; quantity: number; price: number; unit_cost: number | null }[];
}
export interface ReportExpense {
  description: string;
  amount: number;
  expense_date: string;
}
export interface ReportPurchaseOrder {
  order_date: string;
  total_cost: number;
  status: string;
}

export interface ReportDigest {
  period_days: number;
  sales: { count: number; revenue: number; discounts: number };
  purchases: { count: number; total_cost: number };
  expenses: { count: number; total: number; items: { description: string; amount: number; date: string }[] };
  profit: { gross: number; net: number };
  products: { name: string; quantity_sold: number; revenue: number; current_stock: number | null }[];
  daily_revenue: { date: string; revenue: number }[];
}

/** A sale is worth `total_amount - discount` (total_amount is the pre-discount line sum). */
export const netSaleAmount = (s: { total_amount: number; discount: number }) => round2(s.total_amount - s.discount);

/**
 * Compact numbers for the model: revenue, COGS (from the per-item cost snapshot, falling back to
 * the purchase-order total when no costs were recorded), expenses, per-product sales with the
 * current stock and a daily revenue series. Keeps the prompt small however busy the shop is.
 */
export function buildReportDigest(input: {
  days: number;
  sales: ReportSale[];
  expenses: ReportExpense[];
  purchaseOrders: ReportPurchaseOrder[];
  stockByProduct: Map<string, number>;
  tz?: string;
}): ReportDigest {
  const { days, sales, expenses, purchaseOrders, stockByProduct } = input;
  const dayFmt = new Intl.DateTimeFormat("en-CA", { timeZone: input.tz ?? "Africa/Algiers" });
  const products = new Map<string, { name: string; quantity_sold: number; revenue: number; current_stock: number | null }>();
  const daily = new Map<string, number>();
  let revenue = 0;
  let discounts = 0;
  let cogs = 0;
  let anyCost = false;

  for (const s of sales) {
    revenue += netSaleAmount(s);
    discounts += s.discount;
    const day = dayFmt.format(new Date(s.sale_date));
    daily.set(day, (daily.get(day) ?? 0) + netSaleAmount(s));
    for (const i of s.items) {
      if (i.unit_cost != null) {
        anyCost = true;
        cogs += i.unit_cost * i.quantity;
      }
      const key = i.product_id ?? i.product_title;
      const row = products.get(key) ?? {
        name: i.product_title,
        quantity_sold: 0,
        revenue: 0,
        current_stock: i.product_id ? (stockByProduct.get(i.product_id) ?? null) : null,
      };
      row.quantity_sold = round2(row.quantity_sold + i.quantity);
      row.revenue = round2(row.revenue + i.price * i.quantity);
      products.set(key, row);
    }
  }
  const poTotal = purchaseOrders.filter((p) => p.status !== "cancelled").reduce((t, p) => t + p.total_cost, 0);
  const expenseTotal = expenses.reduce((t, e) => t + e.amount, 0);
  const costOfGoods = anyCost ? cogs : poTotal;

  return {
    period_days: days,
    sales: { count: sales.length, revenue: round2(revenue), discounts: round2(discounts) },
    purchases: { count: purchaseOrders.length, total_cost: round2(poTotal) },
    expenses: {
      count: expenses.length,
      total: round2(expenseTotal),
      items: expenses.slice(0, 40).map((e) => ({ description: e.description, amount: e.amount, date: e.expense_date.slice(0, 10) })),
    },
    profit: { gross: round2(revenue - costOfGoods), net: round2(revenue - costOfGoods - expenseTotal) },
    products: [...products.values()].sort((a, b) => b.quantity_sold - a.quantity_sold).slice(0, 30),
    daily_revenue: [...daily.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([date, r]) => ({ date, revenue: round2(r) })),
  };
}

export function buildReportSystemPrompt(language: ReportLanguage): string {
  return `You are an AI business analyst. Your task is to provide a clear and concise report on the health of a small retail business, formatted as a single HTML document.

CRITICAL INSTRUCTIONS:
- Your entire output MUST be a valid HTML fragment. Do not include any text outside of the HTML structure, and no markdown code fences.
- Use Tailwind CSS classes for styling. For example: '<h2 class="text-2xl font-bold mt-6 mb-2">Profit Analysis</h2>'.
- Use semantic HTML tags like <h2>, <h3>, <p>, <ul>, <li>, and <strong>. Never use <script>, <style>, <iframe>, inline event handlers or external resources.
- All monetary values must be expressed in Algerian Dinars (DZD, written "Da").

Your HTML report must contain these sections:
1. Executive Summary: a brief, high-level summary of business performance.
2. Profitability Analysis: Gross Profit (sales revenue - cost of goods) and Net Profit (gross profit - expenses). Say whether the business is profitable and flag any areas of concern.
3. Sales Performance: the top-selling products by quantity, as an unordered list (<ul>).
4. Inventory Insights: potential stock shortages from sales trends versus current stock, as an unordered list (<ul>).

The entire response, including every word inside the HTML, must be in ${LANGUAGE_NAMES[language]}.`;
}

export function buildReportUserMessage(digest: ReportDigest): string {
  return `Business data for the last ${digest.period_days} days (JSON):\n${JSON.stringify(digest)}`;
}

/** Models often wrap HTML in a ```html fence or add a preface; keep just the markup. */
export function cleanReportHtml(raw: string): string {
  let text = raw.trim();
  const fence = text.match(/```(?:html)?\s*([\s\S]*?)```/i);
  if (fence) text = fence[1].trim();
  const firstTag = text.indexOf("<");
  const lastTag = text.lastIndexOf(">");
  if (firstTag === -1 || lastTag < firstTag) return "";
  return text.slice(firstTag, lastTag + 1).trim();
}

/** "YYYY-MM-DD" or ISO → Date, undefined when empty/invalid. */
export function parseRangeDate(value: string | undefined | null): Date | undefined {
  if (!value) return undefined;
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? undefined : d;
}

/** Valid IANA zone → itself, otherwise the default. Keeps junk out of the SQL `AT TIME ZONE`. */
export function safeTimeZone(tz: string | undefined | null, fallback = "Africa/Algiers"): string {
  if (!tz) return fallback;
  try {
    new Intl.DateTimeFormat("en", { timeZone: tz });
    return tz;
  } catch {
    return fallback;
  }
}
