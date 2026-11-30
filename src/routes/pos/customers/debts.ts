// Who owes the shop (aged), and what the shop owes its suppliers.
import {
  AGING_BUCKETS,
  ageCustomerDebt,
  emptyBuckets,
  repairCreditAsCharge,
  round2,
  type CreditCharge,
} from "../../../lib/pos-customers";
import { supabaseAdmin } from "../../../lib/supabase";
import { getPos, requirePosRole } from "../../../middleware/pos-auth";
import { bearer, createRoute, errorResponses, json, router } from "../../../openapi";
import { PosDebtsResponse } from "../../../validators/pos-customers";
import { ANY_POS_ROLE, inChunks } from "./shared";

const app = router();
const num = (v: unknown) => Number(v ?? 0);

const route = createRoute({
  method: "get",
  path: "/debts",
  operationId: "posDebtsOverview",
  tags: ["pos"],
  security: bearer,
  middleware: [requirePosRole(...ANY_POS_ROLE)] as const,
  responses: { 200: json(PosDebtsResponse), 401: errorResponses[401], 403: errorResponses[403] },
});
app.openapi(route, async (c) => {
  const { storeId } = getPos(c);

  const [customersRes, suppliersRes, storeRes] = await Promise.all([
    supabaseAdmin
      .from("pos_customers")
      .select("id, name, phone, balance, credit_limit, created_at, last_reminded_at")
      .eq("store_id", storeId)
      .gt("balance", 0)
      .limit(5000),
    supabaseAdmin.from("pos_suppliers").select("id, name, phone, balance").eq("store_id", storeId).gt("balance", 0).order("balance", { ascending: false }).limit(5000),
    supabaseAdmin.from("stores").select("name").eq("id", storeId).maybeSingle(),
  ]);
  if (customersRes.error) return c.json({ error: customersRes.error.message }, 403);
  const customers = (customersRes.data ?? []) as any[];
  const suppliers = (suppliersRes.data ?? []) as any[];
  const cIds = customers.map((x) => x.id as string);
  const sIds = suppliers.map((x) => x.id as string);

  const [sales, repairs, payments, supplierPayments] = await Promise.all([
    inChunks<any>(cIds, (ids) =>
      supabaseAdmin
        .from("pos_sales")
        .select("id, customer_id, sale_date, due_date, total_amount, discount, amount_paid")
        .eq("store_id", storeId)
        .eq("payment_type", "credit")
        .is("cancelled_at", null) // a cancelled sale's debt was removed from the balance
        .in("customer_id", ids)
        .then((r) => r.data ?? [])
    ),
    // Repairs collected with part of the bill left on account.
    inChunks<any>(cIds, (ids) =>
      supabaseAdmin
        .from("pos_repair_jobs")
        .select("id, customer_id, collected_at, due_date, credit_amount, updated_at")
        .eq("store_id", storeId)
        .gt("credit_amount", 0)
        .in("customer_id", ids)
        .then((r) => r.data ?? [])
    ),
    inChunks<any>(cIds, (ids) =>
      supabaseAdmin
        .from("pos_payments")
        .select("customer_id, payment_date")
        .eq("store_id", storeId)
        .eq("kind", "payment")
        .is("voided_at", null)
        .in("customer_id", ids)
        .order("payment_date", { ascending: false })
        .then((r) => r.data ?? [])
    ),
    inChunks<any>(sIds, (ids) =>
      supabaseAdmin
        .from("pos_supplier_payments")
        .select("supplier_id, payment_date")
        .eq("store_id", storeId)
        .in("supplier_id", ids)
        .order("payment_date", { ascending: false })
        .then((r) => r.data ?? [])
    ),
  ]);

  const group = <T extends Record<string, any>>(rows: T[], key: string) => {
    const m = new Map<string, T[]>();
    for (const r of rows) m.set(r[key], [...(m.get(r[key]) ?? []), r]);
    return m;
  };
  const salesBy = group(sales, "customer_id");
  const repairsBy = group(repairs, "customer_id");
  const lastPay = new Map<string, string>();
  for (const p of payments) if (!lastPay.has(p.customer_id)) lastPay.set(p.customer_id, p.payment_date);
  const lastSupPay = new Map<string, string>();
  for (const p of supplierPayments) if (!lastSupPay.has(p.supplier_id)) lastSupPay.set(p.supplier_id, p.payment_date);

  const now = new Date();
  const buckets = emptyBuckets();
  const rows = customers
    // Float residue can leave a "paid" customer at 0.0000001.
    .filter((x) => round2(num(x.balance)) > 0)
    .map((x) => {
      const charges: CreditCharge[] = [
        ...(salesBy.get(x.id) ?? []).map((s) => ({
          id: s.id,
          saleDate: s.sale_date,
          dueDate: s.due_date,
          totalAmount: num(s.total_amount),
          discount: num(s.discount),
          amountPaid: num(s.amount_paid),
        })),
        ...(repairsBy.get(x.id) ?? [])
          .map((r) =>
            repairCreditAsCharge({
              id: r.id,
              collectedAt: r.collected_at,
              dueDate: r.due_date,
              creditAmount: num(r.credit_amount),
              updatedAt: r.updated_at,
            })
          )
          .filter((r): r is CreditCharge => r !== null),
      ];
      const aging = ageCustomerDebt(num(x.balance), charges, x.created_at, now);
      for (const b of AGING_BUCKETS) buckets[b] = round2(buckets[b] + aging.buckets[b]);
      return {
        id: x.id as string,
        name: x.name as string,
        phone: (x.phone ?? null) as string | null,
        balance: aging.outstanding,
        credit_limit: x.credit_limit == null ? null : num(x.credit_limit),
        overdue_amount: aging.overdueAmount,
        oldest_age_days: aging.oldestAgeDays,
        next_due_date: aging.nextDueDate?.toISOString() ?? null,
        last_payment_date: lastPay.get(x.id) ?? null,
        last_reminded_at: (x.last_reminded_at ?? null) as string | null,
      };
    })
    // Most urgent first: overdue money, then the largest balances.
    .sort((a, b) => b.overdue_amount - a.overdue_amount || b.balance - a.balance);

  const supplierRows = suppliers
    .filter((s) => round2(num(s.balance)) > 0)
    .map((s) => ({
      id: s.id as string,
      name: s.name as string,
      phone: (s.phone ?? null) as string | null,
      balance: round2(num(s.balance)),
      last_payment_date: lastSupPay.get(s.id) ?? null,
    }));

  const sum = (xs: number[]) => round2(xs.reduce((a, b) => a + b, 0));
  return c.json(
    {
      receivable: sum(rows.map((r) => r.balance)),
      overdue: sum(rows.map((r) => r.overdue_amount)),
      payable: sum(supplierRows.map((s) => s.balance)),
      buckets,
      customers: rows,
      suppliers: supplierRows,
      shop_name: (storeRes.data as { name: string } | null)?.name ?? null,
    },
    200
  );
});

export default app;
