// Flexy / cards orchestration: catalog, price, reserve (money out), call Chargily, settle.
// Money moves ONLY in the flexy_reserve / flexy_settle SQL functions (migration
// 20261130170000_flexy.sql). The Chargily rules live in flexy-dispatch.ts.
import { env } from "../config/env";
import { createCatalogCache, createChargilyProClient, providerCost, TOPUP_MAX, TOPUP_MIN, type ProCatalog, type ProOperator } from "./chargily-pro";
import { dispatchTopup, dispatchVoucher, reconcileOrder, type DispatchOrder, type SettleArgs, type SettleResult } from "./flexy-dispatch";
import {
  FLEXY_MESSAGES,
  localNumber,
  maskKey,
  matchesOperator,
  merchantPrice,
  nationalNumber,
  needsReconcile,
  operatorKey,
  parseFlexyDbError,
  plainTopupProviderAmount,
  round2,
  validTopupValue,
  type FlexyErrorCode,
} from "./flexy";
import { supabaseAdmin } from "./supabase";

export class FlexyError extends Error {
  constructor(
    readonly status: 400 | 404 | 409 | 503,
    readonly code: FlexyErrorCode,
    message?: string
  ) {
    super(message ?? FLEXY_MESSAGES[code]);
  }
}

// ─── Client + catalog ────────────────────────────────────────────────

let singleton: { client: ReturnType<typeof createChargilyProClient>; catalog: () => Promise<ProCatalog> } | null = null;

export const flexyEnabled = () => !!env.CHARGILY_PRO_API_KEY;

export function flexy() {
  if (!env.CHARGILY_PRO_API_KEY) throw new FlexyError(503, "flexy_unavailable");
  if (!singleton) {
    const client = createChargilyProClient({ apiKey: env.CHARGILY_PRO_API_KEY, baseUrl: env.CHARGILY_PRO_BASE_URL });
    singleton = { client, catalog: createCatalogCache(client) };
  }
  return singleton;
}

async function loadCatalog(): Promise<ProCatalog> {
  try {
    return await flexy().catalog();
  } catch (e) {
    if (e instanceof FlexyError) throw e;
    throw new FlexyError(503, "service_unavailable");
  }
}

/** `{PUBLIC_API_URL}{BASE_PATH}/webhooks/chargily-pro`, null when PUBLIC_API_URL is unset (polling only). */
export const flexyWebhookUrl = () => (env.PUBLIC_API_URL ? `${env.PUBLIC_API_URL}${env.BASE_PATH}/webhooks/chargily-pro` : null);

export async function commissionPcts(): Promise<{ topup: number; voucher: number }> {
  const out = { topup: env.FLEXY_MERCHANT_COMMISSION_PCT, voucher: env.FLEXY_MERCHANT_COMMISSION_PCT };
  const { data } = await supabaseAdmin.from("flexy_settings").select("kind, commission_pct");
  for (const r of data ?? []) if (r.commission_pct != null && (r.kind === "topup" || r.kind === "voucher")) out[r.kind as "topup" | "voucher"] = Number(r.commission_pct);
  return out;
}

// ─── Wallet ──────────────────────────────────────────────────────────

/** The merchant's Blink Cash: blink_wallets (role merchant). `available` = balance − held. */
export async function merchantBalance(userId: string) {
  const { data } = await supabaseAdmin.from("blink_wallets").select("balance, held, status").eq("user_id", userId).eq("role", "merchant").maybeSingle();
  const balance = Number(data?.balance ?? 0);
  const held = Number(data?.held ?? 0);
  return { balance: round2(balance), held: round2(held), available: round2(balance - held), frozen: data?.status === "frozen" };
}

// ─── Catalog view (merchant prices computed here, never by the client) ──

export function catalogView(cat: ProCatalog, pct: { topup: number; voucher: number }) {
  const modesBy = new Map<number, typeof cat.modes>();
  for (const m of cat.modes.filter((m) => m.is_active && m.value > 0)) modesBy.set(m.operator_id, [...(modesBy.get(m.operator_id) ?? []), m]);
  return {
    topup: { min: TOPUP_MIN, max: TOPUP_MAX, quick_amounts: [100, 200, 500, 1000, 2000], commission_pct: pct.topup },
    operators: cat.operators.map((o) => ({
      id: o.id,
      key: operatorKey(o.name),
      name: o.name,
      logo: o.logo ?? null,
      first_number: o.first_number,
      number_length: o.number_length,
      modes: (modesBy.get(o.id) ?? []).map((m) => ({
        id: m.id,
        name: m.mode,
        face_value: m.value,
        price: merchantPrice(m.value, pct.topup),
      })),
    })),
    voucher_categories: cat.categories.map((c) => ({
      id: c.id,
      name: c.name,
      image: c.image ?? null,
      redeem_link: c.redeem_link ?? null,
      redeem_instructions: c.redeem_link_description ?? null,
      cards: cat.vouchers
        .filter((v) => v.card_category_id === c.id)
        .map((v) => ({
          id: v.id,
          name: v.name,
          image: v.image ?? null,
          face_value: v.value,
          price: merchantPrice(v.value, pct.voucher),
          out_of_stock: !!v.out_of_stock,
        })),
    })),
  };
}

// ─── Order rows ──────────────────────────────────────────────────────

export type FlexyOrderRow = {
  id: string;
  store_id: string;
  merchant_id: string;
  staff_id: string | null;
  kind: "topup" | "voucher";
  operator: string | null;
  mode: string | null;
  phone: string | null;
  voucher_id: string | null;
  voucher_name: string | null;
  voucher_category: string | null;
  quantity: number;
  face_value: number | string;
  price: number | string;
  commission_pct: number | string;
  status: string;
  provider_status: string | null;
  voucher_serial: string | null;
  voucher_key: string | null;
  customer_name: string | null;
  error_code: string | null;
  error_message: string | null;
  created_at: string;
  updated_at: string;
  settled_at: string | null;
};

const ORDER_COLS =
  "id, store_id, merchant_id, staff_id, kind, operator, mode, phone, voucher_id, voucher_name, voucher_category, quantity, face_value, price, commission_pct, status, provider_status, voucher_serial, voucher_key, customer_name, error_code, error_message, created_at, updated_at, settled_at";
export const FLEXY_ORDER_COLS = ORDER_COLS;

/** The API shape: masked key by default; `revealKey` only on the purchase response. Chargily's cost is never exposed. */
export function toOrderView(o: FlexyOrderRow, opts: { revealKey?: boolean } = {}) {
  const face = Number(o.face_value);
  const price = Number(o.price);
  return {
    id: o.id,
    kind: o.kind,
    status: o.status as "pending" | "sent" | "failed" | "rejected" | "expired" | "unknown" | "refunded",
    provider_status: o.provider_status,
    operator: o.operator,
    mode: o.mode,
    phone: o.phone,
    voucher_id: o.voucher_id,
    voucher_name: o.voucher_name,
    voucher_category: o.voucher_category,
    quantity: o.quantity,
    face_value: face,
    price,
    commission_pct: Number(o.commission_pct),
    profit: round2(face - price),
    voucher_serial: o.voucher_serial,
    voucher_key: opts.revealKey ? o.voucher_key : null,
    voucher_key_masked: maskKey(o.voucher_key),
    customer_name: o.customer_name,
    error_code: o.error_code,
    error_message: o.error_message,
    refunded: o.status === "refunded",
    created_at: o.created_at,
    updated_at: o.updated_at,
    settled_at: o.settled_at,
  };
}

export async function loadOrder(id: string, storeId: string): Promise<FlexyOrderRow | null> {
  const { data } = await supabaseAdmin.from("flexy_orders").select(ORDER_COLS).eq("id", id).eq("store_id", storeId).maybeSingle();
  return (data as FlexyOrderRow | null) ?? null;
}

// ─── Settle (the one place TS moves money-state) ─────────────────────

export async function settleOrder(orderId: string, a: SettleArgs): Promise<SettleResult> {
  const { data, error } = await supabaseAdmin.rpc("flexy_settle", {
    p_order_id: orderId,
    p_status: a.status,
    p_provider_status: a.provider_status ?? null,
    p_payload: a.payload ?? null,
    p_voucher_serial: a.voucher_serial ?? null,
    p_voucher_key: a.voucher_key ?? null,
    p_error_code: a.error_code ?? null,
    p_error_message: a.error_message ?? null,
  });
  if (error || !data) throw new Error(`[flexy] settle ${orderId} failed: ${error?.message ?? "no result"}`);
  const r = data as SettleResult;
  if (r.conflict) console.error(`[flexy] order ${orderId} is ${r.status} but the provider reported ${a.status}: needs a human`);
  return r;
}

// ─── Reserve ─────────────────────────────────────────────────────────

type Reserve = {
  storeId: string;
  merchantId: string;
  staffId: string | null;
  kind: "topup" | "voucher";
  operator?: string | null;
  mode?: string | null;
  phone?: string | null;
  voucherId?: string | null;
  voucherName?: string | null;
  voucherCategory?: string | null;
  quantity: number;
  face: number;
  price: number;
  commissionPct: number;
  providerAmount: number | null;
  customerName: string | null;
  idempotencyKey: string;
};

async function reserve(r: Reserve): Promise<{ orderId: string; replayed: boolean }> {
  const { data, error } = await supabaseAdmin.rpc("flexy_reserve", {
    p_store_id: r.storeId,
    p_merchant_id: r.merchantId,
    p_staff_id: r.staffId,
    p_kind: r.kind,
    p_operator: r.operator ?? null,
    p_mode: r.mode ?? null,
    p_phone: r.phone ?? null,
    p_voucher_id: r.voucherId ?? null,
    p_voucher_name: r.voucherName ?? null,
    p_voucher_category: r.voucherCategory ?? null,
    p_quantity: r.quantity,
    p_face_value: r.face,
    p_price: r.price,
    p_commission_pct: r.commissionPct,
    p_provider_amount: r.providerAmount,
    p_customer_name: r.customerName,
    p_idempotency_key: r.idempotencyKey,
  });
  if (error || !data) {
    const known = parseFlexyDbError(error?.message);
    if (known?.code === "insufficient_balance") throw new FlexyError(409, "insufficient_balance");
    if (known?.code === "wallet_frozen") throw new FlexyError(409, "wallet_frozen");
    if (known?.code === "invalid_amount") throw new FlexyError(400, "invalid_amount");
    console.error("[flexy] reserve failed:", error?.message);
    throw new FlexyError(503, "service_unavailable");
  }
  const d = data as { order_id: string; replayed: boolean };
  return { orderId: d.order_id, replayed: d.replayed };
}

const toDispatch = (o: FlexyOrderRow): DispatchOrder => ({
  id: o.id,
  kind: o.kind,
  operator: o.operator,
  mode: o.mode,
  phone: o.phone,
  voucher_name: o.voucher_name,
  quantity: o.quantity,
  face_value: Number(o.face_value),
  customer_name: o.customer_name,
  created_at: o.created_at,
});

export type Placer = { storeId: string; merchantId: string; staffId: string | null; storeName?: string };

// ─── Top-up ──────────────────────────────────────────────────────────

export async function placeTopup(who: Placer, input: { operator: string; mode_id?: number; phone: string; value?: number; customer_name?: string; idempotency_key: string }) {
  const [cat, pct] = await Promise.all([loadCatalog(), commissionPcts()]);
  const op: ProOperator | undefined = cat.operators.find((o) => operatorKey(o.name) === input.operator.toLowerCase());
  if (!op) throw new FlexyError(404, "not_found");

  const national = nationalNumber(input.phone);
  if (!national) throw new FlexyError(400, "invalid_number");
  if (!matchesOperator(national, op, operatorKey(op.name))) throw new FlexyError(400, "operator_mismatch");

  let face: number;
  // Plain top-up: the operator's own value-0 "Prepaid" mode name as Chargily lists it, else the env default.
  const plainMode = cat.modes.find((x) => x.operator_id === op.id && x.is_active && x.value <= 0 && /prepaid/i.test(x.mode));
  let mode = plainMode?.mode ?? env.CHARGILY_PRO_DEFAULT_MODE;
  let providerAmount: number;
  const picked = input.mode_id != null ? cat.modes.find((x) => x.id === input.mode_id && x.operator_id === op.id) : undefined;
  if (input.mode_id != null && !picked) throw new FlexyError(404, "not_found");
  if (picked && !picked.is_active) throw new FlexyError(400, "mode_inactive");
  if (picked && picked.value > 0) {
    // A bundle: fixed face value.
    face = picked.value;
    mode = picked.mode;
    providerAmount = providerCost(picked.value, picked.discount);
  } else {
    if (picked) mode = picked.mode; // a value-0 mode (Prepaid / Postpaid) with a typed amount
    if (input.value == null || !validTopupValue(input.value)) throw new FlexyError(400, "invalid_amount");
    face = input.value;
    providerAmount = plainTopupProviderAmount(face, op.discount);
  }
  const price = merchantPrice(face, pct.topup);

  const { orderId, replayed } = await reserve({
    ...who,
    kind: "topup",
    operator: operatorKey(op.name),
    mode,
    phone: localNumber(national),
    quantity: 1,
    face,
    price,
    commissionPct: pct.topup,
    providerAmount,
    customerName: input.customer_name?.trim() || who.storeName || null,
    idempotencyKey: input.idempotency_key,
  });
  const order = (await loadOrder(orderId, who.storeId))!;
  if (replayed || order.status !== "pending") return { order, replayed };

  await dispatchTopup(toDispatch(order), flexy().client, settleOrder, { webhookUrl: flexyWebhookUrl(), timeZone: env.CHARGILY_PRO_TIMEZONE, keepLeadingZero: env.CHARGILY_PRO_PHONE_LEADING_ZERO });
  return { order: (await loadOrder(orderId, who.storeId))!, replayed: false };
}

// ─── Voucher ─────────────────────────────────────────────────────────

/** `quantity` cards = `quantity` separate orders (one Chargily request, one key and one refund each). */
export async function placeVouchers(who: Placer, input: { voucher_id: number; quantity: number; customer_name?: string; idempotency_key: string }) {
  const [cat, pct] = await Promise.all([loadCatalog(), commissionPcts()]);
  const v = cat.vouchers.find((x) => x.id === input.voucher_id);
  if (!v) throw new FlexyError(404, "not_found");
  if (v.out_of_stock) throw new FlexyError(409, "out_of_stock");
  const price = merchantPrice(v.value, pct.voucher);
  const category = cat.categories.find((c) => c.id === v.card_category_id)?.name ?? v.card_category_name;

  const orders: { order: FlexyOrderRow; replayed: boolean }[] = [];
  for (let i = 0; i < input.quantity; i++) {
    let reserved;
    try {
      reserved = await reserve({
        ...who,
        kind: "voucher",
        voucherId: String(v.id),
        voucherName: v.name,
        voucherCategory: category,
        quantity: 1,
        face: v.value,
        price,
        commissionPct: pct.voucher,
        providerAmount: providerCost(v.value, v.discount),
        customerName: input.customer_name?.trim() || who.storeName || null,
        idempotencyKey: `${input.idempotency_key}:${i}`,
      });
    } catch (e) {
      // Earlier cards of this batch are already bought: return them instead of losing their keys.
      if (orders.length) break;
      throw e;
    }
    const order = (await loadOrder(reserved.orderId, who.storeId))!;
    if (!reserved.replayed && order.status === "pending") {
      await dispatchVoucher({ ...toDispatch(order), value_label: v.value_label }, flexy().client, settleOrder);
      orders.push({ order: (await loadOrder(reserved.orderId, who.storeId))!, replayed: false });
    } else orders.push({ order, replayed: reserved.replayed });
  }
  return orders;
}

// ─── Reconcile ───────────────────────────────────────────────────────

/** One open order: ask Chargily, settle. Returns the fresh row. */
export async function refreshOrder(order: FlexyOrderRow): Promise<FlexyOrderRow> {
  if (order.status !== "pending" && order.status !== "unknown") return order;
  if (flexyEnabled()) await reconcileOrder(toDispatch(order), flexy().client, settleOrder);
  return (await loadOrder(order.id, order.store_id)) ?? order;
}

/**
 * Re-check open orders older than 2 min (a store's, or every store's for the cron). Safe to overlap:
 * settle is idempotent. Never throws.
 */
export async function reconcileOpenOrders(storeId?: string, limit = 20): Promise<{ checked: number }> {
  if (!flexyEnabled()) return { checked: 0 };
  try {
    let q = supabaseAdmin.from("flexy_orders").select(ORDER_COLS).in("status", ["pending", "unknown"]).lte("created_at", new Date(Date.now() - 2 * 60_000).toISOString()).order("created_at").limit(limit);
    if (storeId) q = q.eq("store_id", storeId);
    const { data } = await q;
    const rows = ((data ?? []) as FlexyOrderRow[]).filter((o) => needsReconcile(o));
    await Promise.allSettled(rows.map((o) => refreshOrder(o)));
    return { checked: rows.length };
  } catch (e) {
    console.error("[flexy] reconcile failed:", e instanceof Error ? e.message : e);
    return { checked: 0 };
  }
}
