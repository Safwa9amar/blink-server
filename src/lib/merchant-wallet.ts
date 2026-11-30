// Pure helpers for the merchant wallet (Blink POS Flexy): the online top-up credit, the staff
// list / orders query building and the totals. No env, no database: unit tested in merchant-wallet.test.ts.
import { round2 } from "./agent-split";

export const TOPUP_MIN = 500;
export const TOPUP_MAX = 200_000;
const MAX_IDS = 60;
export const TOPUP_KIND = "topup_online";

/** Escape `%`, `_` and PostgREST list separators out of a search term. */
export const cleanSearch = (q: string) => q.replace(/[%_,()\\*]/g, " ").replace(/\s+/g, " ").trim().slice(0, 80);

/** PostgREST `.or()` over users for a term (name / phone / email). Empty term → null. */
export function userSearchFilter(term: string): string | null {
  const t = cleanSearch(term);
  return t ? `first_name.ilike.%${t}%,last_name.ilike.%${t}%,phone_number.ilike.%${t}%,email.ilike.%${t}%` : null;
}

/** The `.or()` of the flexy orders search: owner / store ids found by name + the order's own phone / card. */
export function flexyOrderSearchFilter(term: string, merchantIds: readonly string[], storeIds: readonly string[]): string | null {
  const t = cleanSearch(term);
  if (!t) return null;
  const parts = [`phone.ilike.%${t}%`, `voucher_name.ilike.%${t}%`, `operator.ilike.%${t}%`];
  // Capped so the request URL stays small; a name that matches more than this should be typed more precisely.
  if (merchantIds.length) parts.push(`merchant_id.in.(${merchantIds.slice(0, MAX_IDS).join(",")})`);
  if (storeIds.length) parts.push(`store_id.in.(${storeIds.slice(0, MAX_IDS).join(",")})`);
  return parts.join(",");
}

/** Inclusive row range of a 1-based page. */
export const pageRange = (page: number, limit: number): [number, number] => [(page - 1) * limit, (page - 1) * limit + limit - 1];

// ─── Online top-up ───────────────────────────────────────────────────

export interface TopupQuote {
  amount: number;
  fees: number;
  total: number;
}

/** What the merchant pays: the wallet receives `amount`; the card is charged `total = amount + fees`. */
export const topupQuote = (amount: number, fees: number): TopupQuote => ({ amount: round2(amount), fees: round2(fees), total: round2(amount + fees) });

export const validTopupAmount = (n: number) => Number.isInteger(n) && n >= TOPUP_MIN && n <= TOPUP_MAX;

/** The purpose row's metadata, written when the checkout starts. */
export function topupMetadata(q: TopupQuote): Record<string, unknown> {
  return { credit_amount: q.amount, fees: q.fees, total: q.total, surface: "pos" };
}

export interface PaymentLike {
  id: string;
  user_id: string;
  amount: number | string;
  metadata?: Record<string, any> | null;
}

export interface WalletPost {
  p_user: string;
  p_role: "merchant";
  p_amount: number;
  p_kind: typeof TOPUP_KIND;
  p_idem: string;
  p_ref_type: "payment";
  p_ref_id: string;
  p_memo: string;
}

/**
 * The ledger post a PAID merchant top-up makes, or null when the row is not a consistent top-up
 * (credit + fees must equal what was asked of the gateway, in DZD). The key is per payment id,
 * so a replayed webhook / sync / late recovery can never credit twice (blink_wallet_post replays it).
 */
export function merchantTopupPost(payment: PaymentLike): WalletPost | null {
  const m = payment.metadata ?? {};
  const credit = Number(m.credit_amount);
  const fees = Number(m.fees ?? 0);
  if (!Number.isFinite(credit) || credit <= 0 || !Number.isFinite(fees) || fees < 0) return null;
  // The charged total in dinars: the row itself, or its dinar base when the provider charges another currency.
  const totalDzd = Number(m.base_amount ?? payment.amount);
  if (Math.round((credit + fees) * 100) !== Math.round(totalDzd * 100)) return null;
  return {
    p_user: payment.user_id,
    p_role: "merchant",
    p_amount: round2(credit),
    p_kind: TOPUP_KIND,
    p_idem: `merchant_topup:${payment.id}`,
    p_ref_type: "payment",
    p_ref_id: payment.id,
    p_memo: "Online top-up",
  };
}

/** Credits the wallet (injected `post` = the blink_wallet_post RPC). false = not creditable / the RPC failed. */
export async function creditMerchantTopup(payment: PaymentLike, post: (args: WalletPost) => Promise<{ error: { message: string } | null }>): Promise<boolean> {
  const args = merchantTopupPost(payment);
  if (!args) return false;
  const { error } = await post(args);
  return !error;
}

// ─── Totals + list shaping ───────────────────────────────────────────

export interface OrderMoney {
  face_value: number | string;
  price: number | string;
  provider_amount: number | string | null;
}

/** Totals over DELIVERED orders; blink_margin = sum(price - provider_amount) (orders without a provider amount are skipped from the margin). */
export function flexyTotals(rows: readonly OrderMoney[]) {
  let face = 0;
  let price = 0;
  let provider = 0;
  let margin = 0;
  for (const r of rows) {
    face += Number(r.face_value);
    price += Number(r.price);
    if (r.provider_amount != null) {
      provider += Number(r.provider_amount);
      margin += Number(r.price) - Number(r.provider_amount);
    }
  }
  return { count: rows.length, face_value: round2(face), price: round2(price), provider_amount: round2(provider), blink_margin: round2(margin) };
}

export interface MerchantListItem {
  user_id: string;
  name: string | null;
  phone: string | null;
  email: string | null;
  stores: { id: string; name: string }[];
  balance: number;
  held: number;
  status: string;
}

/** Balance desc, then name (case-insensitive, nulls last). */
export function sortMerchants<T extends { balance: number; name: string | null }>(items: readonly T[]): T[] {
  return [...items].sort((a, b) => b.balance - a.balance || (a.name ?? "￿").localeCompare(b.name ?? "￿", undefined, { sensitivity: "base" }));
}

/** A merchant without a wallet row yet is an empty, active wallet. */
export const walletOrEmpty = (w: { balance: number | string; held: number | string; status: string } | undefined) => ({
  balance: round2(Number(w?.balance ?? 0)),
  held: round2(Number(w?.held ?? 0)),
  status: w?.status ?? "active",
});
