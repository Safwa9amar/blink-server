// Chargily Pro v1 client (Flexy top-ups + cards). Docs: https://dev.chargily.com/pro-v1/documentation
// ONE Blink-owned account; sandbox = a test ACCOUNT's key (no separate URL).
//   auth      X-Authorization: <api key>
//   errors    { message, status: false }
//   webhook   header X-Signature = hex HMAC-SHA256(raw body, secret)
// Pure of `env` (config is passed in) so the tests drive it with a fake fetch.
import { verifyHmacSha256Hex } from "./payments/core";

export const CHARGILY_PRO_DEFAULT_BASE_URL = "https://pro.chargily.net/api/v1";

/**
 * AMBIGUITY: the docs list most endpoints under /api/v1/... but the voucher request,
 * sold-vouchers and deposit sections show /api/voucher/... without /v1. All paths are
 * constants relative to the base URL; if the voucher purchase 404s in production, change
 * VOUCHER_REQUESTS / VOUCHER_SOLD to "/../voucher/..." style or point the base elsewhere.
 */
export const CHARGILY_PRO_PATHS = {
  balance: "/user/balance",
  topupRequests: "/topup/requests",
  topupRecheck: "/topup/recheckProcessingRequests",
  topupCheckExisting: "/topup/checkExistingOperation",
  topupOperators: "/topup/operators",
  topupModes: "/topup/modes",
  vouchers: "/voucher/vouchers",
  voucherCategories: "/voucher/categories",
  voucherRequests: "/voucher/requests",
  voucherSold: "/voucher/sold",
} as const;

export const TOPUP_MIN = 10;
export const TOPUP_MAX = 5000;

/** Seconds Chargily accepts a request's created_at for. */
export const CREATED_AT_TOLERANCE_S = 30;

// ─── Errors ──────────────────────────────────────────────────────────

/** Our names for what Chargily said. */
export type ChargilyErrorCode =
  | "insufficient_provider_balance" // 402: Blink's Chargily balance / voucher inventory is short
  | "invalid_number" //               422
  | "mode_inactive" //                403
  | "not_found" //                    404 operator / mode / voucher
  | "service_unavailable" //          410 subscription expired
  | "number_cooldown" //              413 a request for this number is still pending (3 min)
  | "rate_limited" //                 429
  | "bad_request" //                  400
  | "provider_auth" //                401: our API key is wrong
  | "duplicate" //                    409: this request_number already exists = it may have gone through
  | "provider_error" //               5xx
  | "network" //                      timeout / unreachable
  | "unknown_response";

/**
 * `definitive` = Chargily refused the request and nothing was charged (safe to refund).
 * `unknown`    = we cannot tell (network, timeout, 5xx, 409, odd status): NEVER refund, reconcile.
 */
export type ErrorOutcome = "definitive" | "unknown";

export class ChargilyProError extends Error {
  constructor(
    message: string,
    readonly code: ChargilyErrorCode,
    readonly outcome: ErrorOutcome,
    readonly httpStatus: number | null
  ) {
    super(message);
    this.name = "ChargilyProError";
  }
}

/** Map an HTTP error status to our code + whether the outcome is known. */
export function mapChargilyError(status: number, message: string): ChargilyProError {
  const e = (code: ChargilyErrorCode, outcome: ErrorOutcome) => new ChargilyProError(message || code, code, outcome, status);
  switch (status) {
    case 400:
      return e("bad_request", "definitive");
    case 401:
      return e("provider_auth", "definitive");
    case 402:
      return e("insufficient_provider_balance", "definitive");
    case 403:
      return e("mode_inactive", "definitive");
    case 404:
      return e("not_found", "definitive");
    case 409:
      // request_number is ours and unique: a duplicate means an earlier attempt reached Chargily.
      return e("duplicate", "unknown");
    case 410:
      return e("service_unavailable", "definitive");
    case 413:
      return e("number_cooldown", "definitive");
    case 422:
      return e("invalid_number", "definitive");
    case 429:
      return e("rate_limited", "definitive");
    default:
      return status >= 500 ? e("provider_error", "unknown") : e("unknown_response", "unknown");
  }
}

// ─── Wire types (docs; amounts of /user/balance are cents) ───────────

export type ProOperator = {
  id: number;
  name: string;
  logo?: string | null;
  country_code?: string;
  first_number: string[];
  number_length: number[];
  discount: number;
  mode_discount?: number;
};

export type ProMode = {
  id: number;
  mode: string;
  operator: string;
  value: number;
  amount: number;
  discount: number;
  operator_id: number;
  is_active: boolean;
  country_code?: string;
};

export type ProVoucher = {
  id: number;
  name: string;
  image?: string | null;
  /** Face value in DZD, parsed from Chargily's label ("100 DA" -> 100). */
  value: number;
  /** Chargily's own value label, sent back as-is when buying ("100 DA"). */
  value_label: string;
  amount: number;
  discount: number;
  redeem?: string | null;
  card_category_id: number;
  card_category_name: string;
  category_image?: string | null;
  out_of_stock: boolean;
  country_code?: string;
};

export type ProCategory = {
  id: number;
  name: string;
  image?: string | null;
  redeem_link?: string | null;
  redeem_link_description?: string | null;
  country_code?: string;
};

export type ProTopupQueue = {
  id?: number;
  request_number: string;
  phone_number?: string;
  value?: number;
  status: string;
  mode?: string;
  operator?: string;
};

export type ProVoucherPurchase = { voucher_serial: string | null; voucher_key: string | null };

// ─── Client ──────────────────────────────────────────────────────────

export type ChargilyProConfig = {
  apiKey: string;
  baseUrl?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
};

export type ChargilyProClient = ReturnType<typeof createChargilyProClient>;

export function createChargilyProClient(cfg: ChargilyProConfig) {
  const base = (cfg.baseUrl ?? CHARGILY_PRO_DEFAULT_BASE_URL).replace(/\/$/, "");
  const doFetch = cfg.fetchImpl ?? fetch;
  const timeout = cfg.timeoutMs ?? 15_000;

  async function call<T>(path: string, init: { method?: string; body?: unknown; auth?: boolean } = {}): Promise<T> {
    let res: Response;
    try {
      res = await doFetch(`${base}${path}`, {
        method: init.method ?? "GET",
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
          ...(init.auth === false ? {} : { "X-Authorization": cfg.apiKey }),
        },
        body: init.body === undefined ? undefined : JSON.stringify(init.body),
        signal: AbortSignal.timeout(timeout),
      });
    } catch (e) {
      throw new ChargilyProError(`Chargily Pro unreachable: ${(e as Error).name}`, "network", "unknown", null);
    }
    const text = await res.text().catch(() => "");
    let body: any = null;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      /* non-JSON body */
    }
    if (!res.ok) throw mapChargilyError(res.status, typeof body?.message === "string" ? body.message : res.statusText);
    // A 2xx whose body says status:false is a refusal we cannot classify: unknown.
    if (body && body.status === false) throw new ChargilyProError(String(body.message ?? "refused"), "unknown_response", "unknown", res.status);
    return (body ?? {}) as T;
  }

  return {
    /** `{balance, bonus}` in CENTS. */
    getBalance: () => call<{ balance: number; bonus: number }>(CHARGILY_PRO_PATHS.balance),
    getOperators: async () => normalizeOperators((await call<{ operators?: unknown[] }>(CHARGILY_PRO_PATHS.topupOperators, { auth: false })).operators),
    getModes: async () => normalizeModes((await call<{ modes?: unknown[] }>(CHARGILY_PRO_PATHS.topupModes, { auth: false })).modes),
    getVouchers: async () => normalizeVouchers((await call<{ cards?: unknown[] }>(CHARGILY_PRO_PATHS.vouchers, { auth: false })).cards),
    getCategories: async () => normalizeCategories((await call<{ categories?: unknown[] }>(CHARGILY_PRO_PATHS.voucherCategories, { auth: false })).categories),

    createTopup: (b: {
      request_number: string;
      customer_name: string;
      phone_number: string;
      value: number;
      operator: string;
      mode: string;
      webhook_url?: string;
      created_at: string;
    }) => call<{ message?: string; status?: boolean }>(CHARGILY_PRO_PATHS.topupRequests, { method: "POST", body: { country_code: "DZ", ...b } }),

    getTopup: async (requestNumber: string) =>
      (await call<{ topupQueue?: ProTopupQueue }>(`${CHARGILY_PRO_PATHS.topupRequests}/${encodeURIComponent(requestNumber)}`)).topupQueue ?? null,

    /** Ask Chargily to re-send the webhooks of these processing requests. */
    recheckProcessing: (ids: (string | number)[]) => call<unknown>(CHARGILY_PRO_PATHS.topupRecheck, { method: "POST", body: { ids } }),
    checkExistingOperation: (ids: (string | number)[]) => call<unknown>(CHARGILY_PRO_PATHS.topupCheckExisting, { method: "POST", body: { ids } }),

    /** Synchronous: the code comes back in the 201. */
    buyVoucher: async (b: { quantity: number; voucher_name: string; value: number | string; customer_name: string; request_number: string }): Promise<ProVoucherPurchase> => {
      const r = await call<{ voucher_serial?: string; voucher_key?: string }>(CHARGILY_PRO_PATHS.voucherRequests, {
        method: "POST",
        body: { ...b, value: String(b.value), country_code: "dz" },
      });
      return { voucher_serial: r.voucher_serial ?? null, voucher_key: r.voucher_key ?? null };
    },

    /** request_number -> voucher key. SENSITIVE: never log the result. */
    getSoldVouchers: async () => (await call<{ voucherRequests?: Record<string, string> }>(CHARGILY_PRO_PATHS.voucherSold)).voucherRequests ?? {},
  };
}

// ─── Webhook ─────────────────────────────────────────────────────────

/** X-Signature = hex HMAC-SHA256 of the RAW body with the account secret (timing-safe). */
export function verifyProWebhook(rawBody: string, signature: string | null | undefined, secret: string | undefined): boolean {
  if (!secret) return false;
  return verifyHmacSha256Hex(rawBody, signature?.trim(), secret);
}

export type ProWebhookPayload = {
  request_number: string;
  phone_number?: string;
  value?: number;
  status: string;
  operator?: string;
  mode?: string;
};

export function parseProWebhook(rawBody: string): ProWebhookPayload | null {
  try {
    const p = JSON.parse(rawBody)?.payload;
    if (!p || typeof p.request_number !== "string" || typeof p.status !== "string") return null;
    return p as ProWebhookPayload;
  } catch {
    return null;
  }
}

// ─── Catalog cache (10 min, serve stale on error) ────────────────────

export type ProCatalog = {
  operators: ProOperator[];
  modes: ProMode[];
  vouchers: ProVoucher[];
  categories: ProCategory[];
  fetched_at: number;
};

export const CATALOG_TTL_MS = 10 * 60 * 1000;

export function createCatalogCache(client: Pick<ChargilyProClient, "getOperators" | "getModes" | "getVouchers" | "getCategories">, ttlMs = CATALOG_TTL_MS, now: () => number = Date.now) {
  let cached: ProCatalog | null = null;
  let inflight: Promise<ProCatalog> | null = null;
  return async function get(): Promise<ProCatalog> {
    if (cached && now() - cached.fetched_at < ttlMs) return cached;
    inflight ??= (async () => {
      try {
        // Modes / vouchers are optional parts: one failing must not hide the rest.
        const [operators, modes, vouchers, categories] = await Promise.all([
          client.getOperators(),
          client.getModes().catch(() => cached?.modes ?? []),
          client.getVouchers().catch(() => cached?.vouchers ?? []),
          client.getCategories().catch(() => cached?.categories ?? []),
        ]);
        cached = { operators, modes, vouchers, categories, fetched_at: now() };
        return cached;
      } catch (e) {
        if (cached) return cached; // stale beats nothing
        throw e;
      } finally {
        inflight = null;
      }
    })();
    return inflight;
  };
}

// ─── created_at ──────────────────────────────────────────────────────

/** `YYYY-MM-DD HH:MM:SS` in `timeZone` (Chargily rejects a request older than 30 s). */
export function formatCreatedAt(d: Date, timeZone = "Africa/Algiers"): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    hour12: false,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(d);
  const g = (t: string) => parts.find((p) => p.type === t)?.value ?? "00";
  const hour = g("hour") === "24" ? "00" : g("hour");
  return `${g("year")}-${g("month")}-${g("day")} ${hour}:${g("minute")}:${g("second")}`;
}

// ─── Live catalog normalisation ──────────────────────────────────────
// The live API differs from the docs: numbers come as strings ("9", "4.00", "100 DA"),
// booleans as 0/1, and the operator list includes non-Algerian operators (AT&T,
// Orange FR, Vodafone UK) whose prefixes collide with ours. Normalise once here.

type Raw = Record<string, unknown>;

/** "4.00" -> 4, "100 DA" -> 100, "1 000" -> 1000; NaN/empty -> 0. */
export function toNum(v: unknown): number {
  if (typeof v === "number") return Number.isFinite(v) ? v : 0;
  const n = parseFloat(String(v ?? "").replace(/\s/g, "").replace(",", ".").replace(/[^\d.-]/g, ""));
  return Number.isFinite(n) ? n : 0;
}
const toBool = (v: unknown) => v === true || v === 1 || v === "1" || v === "true";
const isDz = (c: unknown) => c == null || c === "" || String(c).toUpperCase() === "DZ";
const rows = (a: unknown[] | undefined) => (Array.isArray(a) ? a : []).filter((r): r is Raw => !!r && typeof r === "object");
const strOrNull = (v: unknown) => (v == null || v === "" ? null : String(v));

export function normalizeOperators(a: unknown[] | undefined): ProOperator[] {
  return rows(a)
    .filter((o) => isDz(o.country_code))
    .map((o) => ({
      id: toNum(o.id),
      name: String(o.name ?? ""),
      logo: strOrNull(o.logo),
      country_code: "DZ",
      first_number: (Array.isArray(o.first_number) ? o.first_number : []).map((x) => String(x).trim()).filter(Boolean),
      number_length: (Array.isArray(o.number_length) ? o.number_length : []).map(toNum).filter((n) => n > 0),
      discount: toNum(o.discount),
      mode_discount: toNum(o.mode_discount),
    }));
}

export function normalizeModes(a: unknown[] | undefined): ProMode[] {
  return rows(a)
    .filter((m) => isDz(m.country_code))
    .map((m) => ({
      id: toNum(m.id),
      mode: String(m.mode ?? ""),
      operator: String(m.operator ?? ""),
      value: toNum(m.value),
      amount: toNum(m.amount),
      discount: toNum(m.discount),
      operator_id: toNum(m.operator_id),
      is_active: toBool(m.is_active),
      country_code: "DZ",
    }));
}

export function normalizeVouchers(a: unknown[] | undefined): ProVoucher[] {
  return rows(a)
    .filter((v) => isDz(v.country_code))
    .map((v) => ({
      id: toNum(v.id),
      name: String(v.name ?? ""),
      image: strOrNull(v.image),
      value: toNum(v.value) || toNum(v.amount),
      value_label: String(v.value ?? v.amount ?? ""),
      amount: toNum(v.amount),
      discount: toNum(v.discount),
      redeem: strOrNull(v.redeem),
      card_category_id: toNum(v.card_category_id),
      card_category_name: String(v.card_category_name ?? ""),
      category_image: strOrNull(v.category_image),
      out_of_stock: toBool(v.out_of_stock),
      country_code: "DZ",
    }))
    .filter((v) => v.value > 0);
}

export function normalizeCategories(a: unknown[] | undefined): ProCategory[] {
  return rows(a)
    .filter((c) => isDz(c.country_code))
    .map((c) => ({
      id: toNum(c.id),
      name: String(c.name ?? ""),
      image: strOrNull(c.image),
      redeem_link: strOrNull(c.redeem_link),
      redeem_link_description: strOrNull(c.redeem_link_description),
      country_code: "DZ",
    }));
}

/** Chargily's cost for a face value after its discount %. */
export const providerCost = (face: number, discountPct: number) => Math.round(face * (1 - discountPct / 100) * 100) / 100;
