import { supabaseAdmin } from "./supabase";

// In-store (Blink POS) figures for the merchant dashboard / earnings. These are walk-in sales
// rung up on the till: no Blink commission, no dues — never mix them into the online numbers.

export interface InStoreSale {
  store_id: string;
  total_amount: number | string;
}

export interface InStoreFigures {
  revenue: number;
  sales_count: number;
  avg_ticket: number;
}

const round2 = (n: number) => Math.round(n * 100) / 100;

export function summarizeInStore(sales: ReadonlyArray<Pick<InStoreSale, "total_amount">>): InStoreFigures {
  const revenue = sales.reduce((t, s) => t + (Number(s.total_amount) || 0), 0);
  const sales_count = sales.length;
  return {
    revenue: round2(revenue),
    sales_count,
    avg_ticket: sales_count ? round2(revenue / sales_count) : 0,
  };
}

const PAGE = 1000;

/** pos_sales of the given stores with sale_date in [start, end). Never throws: an error means "no in-store data". */
export async function fetchInStoreSales(storeIds: string[], start: Date, end: Date): Promise<InStoreSale[]> {
  if (!storeIds.length) return [];
  const rows: InStoreSale[] = [];
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await supabaseAdmin
      .from("pos_sales")
      .select("store_id, total_amount")
      .in("store_id", storeIds)
      .is("cancelled_at", null) // cancelled / refunded sales are not revenue
      .gte("sale_date", start.toISOString())
      .lt("sale_date", end.toISOString())
      .order("sale_date", { ascending: true })
      .range(from, from + PAGE - 1);
    if (error) return rows;
    rows.push(...((data ?? []) as InStoreSale[]));
    if (!data || data.length < PAGE) break;
  }
  return rows;
}

export async function inStoreFigures(storeIds: string[], start: Date, end: Date): Promise<InStoreFigures> {
  return summarizeInStore(await fetchInStoreSales(storeIds, start, end));
}
