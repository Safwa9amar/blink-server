// Flexy / cards: the pure rules (phone, pricing, status mapping, masking, messages).
// No env, no DB: unit-tested in flexy.test.ts. Orchestration lives in flexy-orders.ts.
import { TOPUP_MAX, TOPUP_MIN, type ChargilyErrorCode } from "./chargily-pro";

export const round2 = (n: number) => Math.round(n * 100) / 100;

// ─── Pricing ─────────────────────────────────────────────────────────

/** What the merchant pays: face × (1 − commission/100), 2 dp. Never taken from the client. */
export function merchantPrice(faceValue: number, commissionPct: number): number {
  const pct = Number.isFinite(commissionPct) ? Math.min(Math.max(commissionPct, 0), 99.99) : 0;
  return round2(faceValue * (1 - pct / 100));
}

/** Chargily's cost of a plain top-up from the operator's discount %. */
export function plainTopupProviderAmount(value: number, operatorDiscountPct: number): number {
  return round2(value * (1 - (operatorDiscountPct || 0) / 100));
}

// ─── Phone ───────────────────────────────────────────────────────────

/**
 * Digits of the 9-digit national number (no leading 0): accepts `0555 12 34 56`,
 * `+213 555 12 34 56`, `00213555123456`, `555123456`. null when it is not an Algerian
 * mobile-looking number.
 */
export function nationalNumber(input: string): string | null {
  let d = String(input ?? "").replace(/[\s().-]/g, "");
  if (d.startsWith("+")) d = d.slice(1);
  if (!/^\d+$/.test(d)) return null;
  if (d.startsWith("00213")) d = d.slice(5);
  else if (d.startsWith("213") && d.length === 12) d = d.slice(3);
  else if (d.startsWith("0")) d = d.slice(1);
  return /^[567]\d{8}$/.test(d) ? d : null;
}

/** Local display / matching form: 0XXXXXXXXX. */
export const localNumber = (national: string) => `0${national}`;

/**
 * The number as Chargily wants it. AMBIGUITY: the docs example is "555000111" (no leading 0)
 * with number_length [9], but first_number is ["05","06","07"]. Default = without the 0;
 * flip with CHARGILY_PRO_PHONE_LEADING_ZERO=true. One function, both tested.
 */
export function toProviderPhone(national: string, keepLeadingZero: boolean): string {
  return keepLeadingZero ? `0${national}` : national;
}

export type PhoneRules = { first_number: string[]; number_length: number[] };

/** First digits of each operator when the catalog lacks prefixes (ARPT allocation). */
export const FALLBACK_PREFIXES: Record<string, string[]> = { mobilis: ["6"], djezzy: ["7"], ooredoo: ["5"] };

const stripZero = (p: string) => p.replace(/^0/, "");

/** Does this national number belong to the operator (prefixes accepted with or without the 0)? */
export function matchesOperator(national: string, rules: PhoneRules | null | undefined, operatorKey?: string): boolean {
  const prefixes = (rules?.first_number?.length ? rules.first_number : (operatorKey && FALLBACK_PREFIXES[operatorKey]) || []).map(stripZero).filter(Boolean);
  if (!prefixes.some((p) => national.startsWith(p))) return false;
  const lengths = rules?.number_length?.length ? rules.number_length : [9];
  // number_length may count the leading 0 or not.
  return lengths.some((l) => l === national.length || l === national.length + 1);
}

/** Auto-detect (server mirror of the POS helper): which operator key owns this number. */
export function detectOperator(national: string, operators: { key: string; first_number: string[]; number_length: number[] }[]): string | null {
  return operators.find((o) => matchesOperator(national, o, o.key))?.key ?? null;
}

export const operatorKey = (name: string) => name.trim().toLowerCase().replace(/\s+/g, "");

// ─── Top-up value ────────────────────────────────────────────────────

export const validTopupValue = (v: number) => Number.isInteger(v) && v >= TOPUP_MIN && v <= TOPUP_MAX;

// ─── Status mapping ──────────────────────────────────────────────────

export type Verdict = "pending" | "sent" | "failed" | "rejected" | "expired";

/** Chargily topup status -> our verdict. Anything unrecognised stays pending (never refund on a guess). */
export function verdictFromProvider(status: string | null | undefined): Verdict {
  switch (String(status ?? "").toLowerCase()) {
    case "sent":
      return "sent";
    case "failed":
      return "failed";
    case "rejected":
      return "rejected";
    case "expired":
      return "expired";
    default:
      return "pending";
  }
}

export const isFailureVerdict = (v: string): v is "failed" | "rejected" | "expired" => v === "failed" || v === "rejected" || v === "expired";

/** A pending/unknown order is re-checked once it is older than this. */
export const RECONCILE_AFTER_MS = 2 * 60 * 1000;
/** An `unknown` top-up whose request_number Chargily has never heard of after this long is a lost request: refund. */
export const NOT_FOUND_GRACE_MS = 5 * 60 * 1000;

export const needsReconcile = (o: { status: string; updated_at: string; created_at: string }, now = Date.now()) =>
  (o.status === "pending" || o.status === "unknown") && now - Date.parse(o.created_at) >= RECONCILE_AFTER_MS;

// ─── Masking ─────────────────────────────────────────────────────────

/** `••••1234`: the last 4 characters only. */
export function maskKey(key: string | null | undefined): string | null {
  if (!key) return null;
  const tail = key.replace(/\s/g, "").slice(-4);
  return `••••${tail}`;
}

// ─── Errors: the merchant-facing meaning ─────────────────────────────

export type FlexyErrorCode =
  | "flexy_unavailable"
  | "insufficient_balance"
  | "wallet_frozen"
  | "invalid_number"
  | "operator_mismatch"
  | "invalid_amount"
  | "not_found"
  | "out_of_stock"
  | "number_cooldown"
  | "service_unavailable"
  | "rate_limited"
  | "mode_inactive"
  | "order_failed";

/** Chargily error -> what the till shows. Provider-side balance problems are "service unavailable" to a merchant. */
export function merchantErrorCode(c: ChargilyErrorCode): FlexyErrorCode {
  switch (c) {
    case "insufficient_provider_balance":
      return "service_unavailable";
    case "invalid_number":
      return "invalid_number";
    case "mode_inactive":
      return "mode_inactive";
    case "not_found":
      return "not_found";
    case "number_cooldown":
      return "number_cooldown";
    case "rate_limited":
      return "rate_limited";
    case "service_unavailable":
    case "provider_auth":
      return "service_unavailable";
    default:
      return "order_failed";
  }
}

export const FLEXY_MESSAGES: Record<FlexyErrorCode, string> = {
  flexy_unavailable: "Flexy is not available right now.",
  insufficient_balance: "Not enough Blink Cash. Top up your Blink Cash and try again.",
  wallet_frozen: "Your Blink Cash is frozen. Contact Blink support.",
  invalid_number: "That number is not valid for this operator.",
  operator_mismatch: "That number does not belong to the selected operator.",
  invalid_amount: "That amount is not allowed.",
  not_found: "That offer is no longer available.",
  out_of_stock: "That card is out of stock.",
  number_cooldown: "This number was topped up less than 3 minutes ago. Try again shortly.",
  service_unavailable: "The service is temporarily unavailable. You were not charged.",
  rate_limited: "Too many requests. Wait a moment and try again.",
  mode_inactive: "That offer is not active right now.",
  order_failed: "The order failed. You were not charged.",
};

/** Parse 'POS|code|message' raised by the flexy_* SQL functions. */
export function parseFlexyDbError(message: string | undefined | null): { code: string; message: string } | null {
  const m = /POS\|([a-z_]+)\|([\s\S]*)/.exec(message ?? "");
  return m ? { code: m[1], message: m[2].trim() } : null;
}
