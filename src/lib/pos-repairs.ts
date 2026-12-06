// Blink POS repairs — pure rules (no I/O), ported from safwanPos `src/lib/{repairs,repair-stats,receipt-image}.ts`.
// The routes (routes/pos/repairs) and the SQL functions (…_pos_repairs.sql) must agree with these.
// Payment kinds / methods are the DB enum values (lower case); statuses are domain codes (upper case).

const round2 = (n: number) => (Number.isFinite(n) ? Math.round((n + Number.EPSILON) * 100) / 100 : 0);
const sum2 = (xs: number[]) => round2(xs.reduce((a, b) => a + b, 0));

/** The workflow, in order. A job normally moves left to right. */
export const REPAIR_STATUSES = [
  "RECEIVED",
  "DIAGNOSING",
  "WAITING_PARTS",
  "IN_REPAIR",
  "READY",
  "COLLECTED",
  "CANCELLED",
] as const;
export type RepairStatus = (typeof REPAIR_STATUSES)[number];

/** Statuses staff can set by hand. Collection goes through the collect endpoint. */
export const SETTABLE_STATUSES = ["RECEIVED", "DIAGNOSING", "WAITING_PARTS", "IN_REPAIR", "READY", "CANCELLED"] as const;

export const isRepairStatus = (v: string): v is RepairStatus => (REPAIR_STATUSES as readonly string[]).includes(v);

/** Still in the shop and still being worked on or waiting for pickup. */
export const isOpenStatus = (status: string) => status !== "COLLECTED" && status !== "CANCELLED";

/** The status the "next step" button moves a job to, if any. */
export function nextStatus(status: string): RepairStatus | null {
  switch (status) {
    case "RECEIVED":
      return "DIAGNOSING";
    case "DIAGNOSING":
    case "WAITING_PARTS":
      return "IN_REPAIR";
    case "IN_REPAIR":
      return "READY";
    default:
      return null;
  }
}

/** Days a collected device stays covered when the job carries a warranty. */
const DAY_MS = 24 * 60 * 60 * 1000;

export type PaymentKind = "deposit" | "payment" | "refund";

export interface RepairMoneyInput {
  laborCost: number;
  discount: number;
  creditAmount: number;
  parts: { quantity: number; unitCost: number; unitPrice: number }[];
  payments: { kind: PaymentKind; amount: number }[];
}

export interface RepairTotals {
  partsPrice: number;
  partsCost: number;
  /** Labour plus parts, less the discount. Never negative. */
  total: number;
  /** Money actually taken at the counter, net of refunds. */
  paid: number;
  /** Put on the customer's account at collection. */
  credit: number;
  /** Still to settle at the counter. Negative means the shop owes a refund. */
  balanceDue: number;
  /** Total less what the parts cost. Labour is the shop's own time. */
  profit: number;
}

export function computeRepairTotals(input: RepairMoneyInput): RepairTotals {
  const partsPrice = sum2(input.parts.map((p) => p.quantity * p.unitPrice));
  const partsCost = sum2(input.parts.map((p) => p.quantity * p.unitCost));
  const total = Math.max(0, round2(input.laborCost + partsPrice - input.discount));
  const paid = sum2(input.payments.map((p) => (p.kind === "refund" ? -p.amount : p.amount)));
  const credit = round2(input.creditAmount);
  return { partsPrice, partsCost, total, paid, credit, balanceDue: round2(total - paid - credit), profit: round2(total - partsCost) };
}

/**
 * What `pos_repair_collect` would put on the customer's account if the device were collected now with
 * `amountNow` taken at the counter. Mirrors the SQL function: `owing = total - paid_amount - credit_amount`
 * (stored columns, so refunds and deposits are already netted into `paid_amount`); a negative `owing` is a
 * deposit that covers the bill (refund, no credit); otherwise `credit = owing - amount_now`.
 * Never negative: an `amountNow` above what is owed makes the function itself refuse, not go on credit.
 */
export function collectCredit(input: {
  laborCost: number;
  discount: number;
  partsPrice: number;
  paidAmount: number;
  creditAmount: number;
  amountNow: number;
}): number {
  const total = Math.max(0, round2(input.laborCost + round2(input.partsPrice) - input.discount));
  const owing = round2(total - input.paidAmount - input.creditAmount);
  if (owing < 0) return 0;
  return Math.max(0, round2(owing - round2(input.amountNow)));
}

/** True when `credit` is more than `maxCredit` by more than the 0.005 rounding tolerance. */
export const creditExceeds = (credit: number, maxCredit: number) => credit > maxCredit + 0.005;

export function warrantyStatus(
  job: { collectedAt: Date | string | null; warrantyDays: number },
  now: Date = new Date()
): { until: Date | null; active: boolean } {
  if (!job.collectedAt || job.warrantyDays <= 0) return { until: null, active: false };
  const until = new Date(new Date(job.collectedAt).getTime() + job.warrantyDays * DAY_MS);
  return { until, active: now.getTime() <= until.getTime() };
}

/** How a ticket number is printed: `R-0042`. */
export const formatTicket = (n: number) => `R-${String(n).padStart(4, "0")}`;

/** Reads a ticket number out of what was typed or scanned (`R-0042`, `r42`, `#42`, `42`); null otherwise. */
export function parseTicketQuery(query: string): number | null {
  const match = /^\s*(?:r-?|#)?0*(\d{1,6})\s*$/i.exec(query);
  if (!match) return null;
  const n = Number(match[1]);
  return n > 0 ? n : null;
}

// ─── Receipt photos ────────────────────────────────────────────────
// Photos arrive as `data:` URLs, resized to a JPEG in the browser first; anything much bigger
// than that, or not an image, is refused before it reaches the AI provider or the database.
export const RECEIPT_MIME_TYPES = ["image/jpeg", "image/png", "image/webp"] as const;
/** Decoded size ceiling. A 1600px JPEG receipt is typically 150-400 KB. */
export const MAX_RECEIPT_BYTES = 3 * 1024 * 1024;

export interface ParsedImage {
  mimeType: (typeof RECEIPT_MIME_TYPES)[number];
  base64: string;
  bytes: number;
}

export function parseImageDataUrl(dataUrl: string): ParsedImage | null {
  const match = /^data:(image\/[a-z+]+);base64,([A-Za-z0-9+/]+={0,2})$/.exec(dataUrl);
  if (!match) return null;
  const mimeType = match[1] as ParsedImage["mimeType"];
  if (!(RECEIPT_MIME_TYPES as readonly string[]).includes(mimeType)) return null;
  const base64 = match[2];
  const padding = base64.endsWith("==") ? 2 : base64.endsWith("=") ? 1 : 0;
  const bytes = (base64.length * 3) / 4 - padding;
  if (bytes <= 0 || bytes > MAX_RECEIPT_BYTES) return null;
  return { mimeType, base64, bytes };
}

// ─── Stats ─────────────────────────────────────────────────────────
// Money is counted when a device is collected (that is when the bill is fixed); intake is counted
// when the job was opened. Buckets follow the caller's clock: `tzOffsetMinutes` = minutes east of UTC.

/** A job ready for this long and still not picked up is flagged. */
export const STALE_PICKUP_DAYS = 7;
/** Longer than this, the chart shows one bar per month instead of per day. */
const DAILY_BUCKET_LIMIT_DAYS = 62;

export interface RepairStatsJob extends RepairMoneyInput {
  status: string;
  deviceModel: string;
  warrantyOfId: string | null;
  createdAt: Date;
  readyAt: Date | null;
  collectedAt: Date | null;
}

export interface RepairStatsPayment {
  kind: PaymentKind;
  amount: number;
  method: "cash" | "card" | "credit";
  createdAt: Date;
}

export interface RepairStatsBucket {
  /** `yyyy-MM-dd` for a day, `yyyy-MM` for a month. */
  key: string;
  received: number;
  collected: number;
  revenue: number;
  profit: number;
}

export interface RepairStats {
  received: number;
  collected: number;
  cancelled: number;
  warrantyReturns: number;
  revenue: number;
  partsCost: number;
  profit: number;
  averageTicket: number;
  cashTaken: number;
  cardTaken: number;
  creditGiven: number;
  medianTurnaroundDays: number | null;
  series: RepairStatsBucket[];
  seriesUnit: "day" | "month";
  topDevices: { model: string; count: number; revenue: number }[];
  openByStatus: { status: string; count: number }[];
  openCount: number;
  openBalanceDue: number;
  stalePickups: number;
  oldestOpenDays: number | null;
}

const inRange = (d: Date | null, from: Date, to: Date): d is Date => d !== null && d.getTime() >= from.getTime() && d.getTime() <= to.getTime();

export function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/** "iPhone 13 pro " and "iphone 13 Pro" are the same device. */
const deviceKey = (model: string) => model.trim().replace(/\s+/g, " ").toLowerCase();

const startOfUtcDay = (ms: number) => ms - (((ms % DAY_MS) + DAY_MS) % DAY_MS);

export function computeRepairStats(
  jobs: RepairStatsJob[],
  payments: RepairStatsPayment[],
  range: { from: Date; to: Date },
  now: Date = new Date(),
  tzOffsetMinutes = 0
): RepairStats {
  const { from, to } = range;
  const off = tzOffsetMinutes * 60_000;
  // "Local" wall-clock instants, read with the UTC getters.
  const local = (d: Date) => new Date(d.getTime() + off);
  const localDay = (d: Date) => startOfUtcDay(d.getTime() + off);

  const unit: "day" | "month" =
    Math.round((localDay(to) - localDay(from)) / DAY_MS) > DAILY_BUCKET_LIMIT_DAYS ? "month" : "day";
  const keyOf = (d: Date) => local(d).toISOString().slice(0, unit === "day" ? 10 : 7);

  const buckets = new Map<string, RepairStatsBucket>();
  const lf = local(from);
  const lt = local(to).getTime();
  let cursor = unit === "day" ? startOfUtcDay(lf.getTime()) : Date.UTC(lf.getUTCFullYear(), lf.getUTCMonth(), 1);
  while (cursor <= lt) {
    const key = new Date(cursor).toISOString().slice(0, unit === "day" ? 10 : 7);
    buckets.set(key, { key, received: 0, collected: 0, revenue: 0, profit: 0 });
    if (unit === "day") cursor += DAY_MS;
    else {
      const c = new Date(cursor);
      cursor = Date.UTC(c.getUTCFullYear(), c.getUTCMonth() + 1, 1);
    }
  }

  const receivedJobs = jobs.filter((j) => inRange(j.createdAt, from, to));
  const collectedJobs = jobs.filter((j) => j.status === "COLLECTED" && inRange(j.collectedAt, from, to));

  for (const job of receivedJobs) {
    const b = buckets.get(keyOf(job.createdAt));
    if (b) b.received += 1;
  }

  const devices = new Map<string, { model: string; count: number; revenue: number }>();
  for (const job of receivedJobs) {
    const key = deviceKey(job.deviceModel);
    if (!key) continue;
    const entry = devices.get(key) ?? { model: job.deviceModel.trim(), count: 0, revenue: 0 };
    entry.count += 1;
    devices.set(key, entry);
  }

  const collectedTotals = collectedJobs.map((job) => {
    const totals = computeRepairTotals(job);
    const b = buckets.get(keyOf(job.collectedAt!));
    if (b) {
      b.collected += 1;
      b.revenue = round2(b.revenue + totals.total);
      b.profit = round2(b.profit + totals.profit);
    }
    const device = devices.get(deviceKey(job.deviceModel));
    if (device) device.revenue = round2(device.revenue + totals.total);
    return totals;
  });

  const revenue = sum2(collectedTotals.map((t) => t.total));
  const turnarounds = collectedJobs
    .map((j) => ((j.readyAt ?? j.collectedAt)!.getTime() - j.createdAt.getTime()) / DAY_MS)
    .filter((d) => d >= 0);
  const medianDays = median(turnarounds);

  const counterTotal = (method: RepairStatsPayment["method"]) =>
    sum2(
      payments
        .filter((p) => p.method === method && inRange(p.createdAt, from, to))
        .map((p) => (p.kind === "refund" ? -p.amount : p.amount))
    );

  const openJobs = jobs.filter((j) => isOpenStatus(j.status));
  const openCounts = new Map<string, number>();
  for (const job of openJobs) openCounts.set(job.status, (openCounts.get(job.status) ?? 0) + 1);
  const oldestOpen = openJobs.reduce<Date | null>((o, j) => (o === null || j.createdAt < o ? j.createdAt : o), null);

  return {
    received: receivedJobs.length,
    collected: collectedJobs.length,
    cancelled: receivedJobs.filter((j) => j.status === "CANCELLED").length,
    warrantyReturns: receivedJobs.filter((j) => j.warrantyOfId !== null).length,
    revenue,
    partsCost: sum2(collectedTotals.map((t) => t.partsCost)),
    profit: sum2(collectedTotals.map((t) => t.profit)),
    averageTicket: collectedJobs.length ? round2(revenue / collectedJobs.length) : 0,
    cashTaken: counterTotal("cash"),
    cardTaken: counterTotal("card"),
    creditGiven: sum2(collectedJobs.map((j) => j.creditAmount)),
    medianTurnaroundDays: medianDays === null ? null : Math.round(medianDays * 10) / 10,
    series: [...buckets.values()],
    seriesUnit: unit,
    topDevices: [...devices.values()].sort((a, b) => b.count - a.count || b.revenue - a.revenue).slice(0, 5),
    openByStatus: REPAIR_STATUSES.filter((s) => openCounts.has(s)).map((status) => ({ status, count: openCounts.get(status)! })),
    openCount: openJobs.length,
    // A deposit ahead of the charges so far is not money the customer owes back.
    openBalanceDue: sum2(openJobs.map((j) => Math.max(0, computeRepairTotals(j).balanceDue))),
    stalePickups: openJobs.filter(
      (j) => j.status === "READY" && j.readyAt && (now.getTime() - j.readyAt.getTime()) / DAY_MS > STALE_PICKUP_DAYS
    ).length,
    oldestOpenDays: oldestOpen ? Math.round((localDay(now) - localDay(oldestOpen)) / DAY_MS) : null,
  };
}
