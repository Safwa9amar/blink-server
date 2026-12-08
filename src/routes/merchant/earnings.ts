import { addSale, feeFromSales, type SalesByRate } from "../../lib/merchant-dues";
import { inStoreFigures } from "../../lib/pos-in-store";
import { itemsSoldCount } from "../../lib/sold-by";
import { supabaseAdmin } from "../../lib/supabase";
import { bearer, createRoute, errorResponses, json, router } from "../../openapi";
import { earningsQuerySchema, MerchantEarningsResponse } from "../../validators/merchant";
import {
  orderRef,
  orderSale,
  ownedStores,
  periodRange,
  round2,
  storeOrders,
  snapshotRate,
  storeRatesFor,
} from "./shared";

const app = router();

// ─── Merchant: earnings for a period (all stores or one) ─────────────
// gross = delivered goods subtotal − customer discounts; commissions/taxes =
// Blink commission + stamp duty on gross sales; net = gross − commissions.
const route = createRoute({
  method: "get",
  path: "/earnings",
  operationId: "getMerchantEarnings",
  tags: ["merchant"],
  security: bearer,
  request: { query: earningsQuerySchema },
  responses: {
    200: json(MerchantEarningsResponse),
    400: errorResponses[400],
    401: errorResponses[401],
    403: errorResponses[403],
  },
});

const PENDING = new Set(["searching", "heading_to_store", "preparation", "pickup", "on_the_way"]);

app.openapi(route, async (c) => {
  const user = c.get("user");
  const { period, from, to, store_id } = c.req.valid("query");
  const range = periodRange(period, from, to);

  const stores = (await ownedStores(user.id)).filter((s) => !store_id || s.id === store_id);
  const names = new Map(stores.map((s) => [s.id, s.name]));
  const [orders, in_store] = await Promise.all([
    storeOrders([...names.keys()], range.start, range.end),
    inStoreFigures([...names.keys()], range.start, range.end),
  ]);
  const current = new Map(await Promise.all(stores.map(async (s) => [s.id, await storeRatesFor(s)] as const)));

  let grossSales = 0;
  const commissionByRate: SalesByRate = new Map();
  const stampByRate: SalesByRate = new Map();
  let discounts = 0;
  let salesCount = 0;
  let itemsSold = 0;
  const operations: any[] = [];

  for (const o of orders) {
    const base = {
      reference: orderRef(o.id),
      store_id: o.store_id,
      store_name: names.get(o.store_id) ?? null,
      created_at: o.created_at,
    };
    if (o.status === "delivered") {
      grossSales += orderSale(o);
      // Each order at the rates it was placed under (a null snapshot: the store's current rate).
      const fallback = current.get(o.store_id);
      const commissionRate = snapshotRate(o.merchant_commission_rate, fallback?.commission ?? 0);
      const stampRate = snapshotRate(o.stamp_duty_rate, fallback?.stamp ?? 0);
      addSale(commissionByRate, commissionRate, orderSale(o));
      addSale(stampByRate, stampRate, orderSale(o));
      discounts += o.discount;
      salesCount += 1;
      itemsSold += itemsSoldCount(o.items);
      const fee = round2(round2(orderSale(o) * commissionRate) + round2(orderSale(o) * stampRate));
      operations.push({ ...base, id: o.id, type: "sale", amount: orderSale(o), fee, status: "completed" });
    } else if (PENDING.has(o.status) && o.merchant_status !== "pending") {
      operations.push({ ...base, id: o.id, type: "sale", amount: orderSale(o), fee: null, status: "pending" });
    } else if (o.status === "canceled" && o.merchant_status && o.merchant_status !== "pending") {
      // Canceled after the merchant accepted it — shows as a refund.
      operations.push({ ...base, id: o.id, type: "refund", amount: -orderSale(o), fee: null, status: "cancelled" });
    }
  }

  let paymentsQ = supabaseAdmin
    .from("merchant_dues_payments")
    .select("*")
    .eq("merchant_id", user.id)
    .gte("created_at", range.start.toISOString())
    .lt("created_at", range.end.toISOString());
  if (store_id) paymentsQ = paymentsQ.eq("store_id", store_id);
  const { data: payments } = await paymentsQ;

  for (const p of payments ?? []) {
    operations.push({
      id: p.id,
      type: "dues",
      reference: null,
      store_id: p.store_id,
      store_name: p.store_id ? names.get(p.store_id) ?? null : null,
      created_at: p.created_at,
      amount: -Number(p.amount),
      fee: null,
      status: p.status === "cancelled" ? "cancelled" : p.status === "pending" ? "pending" : "completed",
    });
  }
  operations.sort((a, b) => b.created_at.localeCompare(a.created_at));

  const gross = round2(grossSales - discounts);
  const commission = feeFromSales(commissionByRate);
  const stamp = feeFromSales(stampByRate);
  const taxes = round2(commission + stamp);

  return c.json(
    {
      in_store,
      net_income: round2(gross - taxes),
      sales_count: salesCount,
      items_sold: itemsSold,
      gross_income: {
        total: gross,
        details: [
          { key: "gross_sales", amount: round2(grossSales) },
          { key: "discounts", amount: -round2(discounts) },
        ],
      },
      commissions_taxes: {
        total: taxes,
        details: [
          { key: "blink_commissions", amount: commission },
          { key: "tax_stamp", amount: stamp },
        ],
      },
      operations,
    },
    200
  );
});

export default app;
