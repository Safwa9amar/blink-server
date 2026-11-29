// Blink POS customers & debts — pure rules (no I/O). Ported from safwanPos
// `src/lib/debt-aging.ts` and the customer/debt server actions.
//
// A customer's `balance` is one running number: credit sales (and repairs left
// on account) raise it, payments and write-offs lower it. It does not say WHICH
// sales are still unpaid, so aging allocates the balance back onto the credit
// charges, newest first (payments settle the oldest debt first, FIFO).

const DAY_MS = 24 * 60 * 60 * 1000;

/** Credit term applied to charges recorded without a due date. */
export const DEFAULT_CREDIT_TERM_DAYS = 30;

export const round2 = (n: number): number => (Number.isFinite(n) ? Math.round((n + Number.EPSILON) * 100) / 100 : 0);

export type AgingBucket = "current" | "days31to60" | "days61to90" | "over90";
export const AGING_BUCKETS: AgingBucket[] = ["current", "days31to60", "days61to90", "over90"];

export interface CreditCharge {
  id: string;
  saleDate: Date | string;
  dueDate: Date | string | null;
  totalAmount: number;
  discount: number;
  amountPaid: number;
}

export interface OutstandingEntry {
  /** Null for the opening balance no charge accounts for. */
  saleId: string | null;
  date: Date;
  dueDate: Date;
  hasExplicitDueDate: boolean;
  amount: number;
  ageDays: number;
  bucket: AgingBucket;
  overdue: boolean;
}

export interface CustomerDebtAging {
  outstanding: number;
  entries: OutstandingEntry[];
  overdueAmount: number;
  oldestAgeDays: number;
  nextDueDate: Date | null;
  buckets: Record<AgingBucket, number>;
}

export const emptyBuckets = (): Record<AgingBucket, number> => ({ current: 0, days31to60: 0, days61to90: 0, over90: 0 });

export function bucketForAge(ageDays: number): AgingBucket {
  if (ageDays <= 30) return "current";
  if (ageDays <= 60) return "days31to60";
  if (ageDays <= 90) return "days61to90";
  return "over90";
}

export const daysBetween = (from: Date, now: Date): number => Math.max(0, Math.floor((now.getTime() - from.getTime()) / DAY_MS));

/** A due date is a calendar day: a debt due "today" is not overdue until the whole day has passed. */
export const isOverdue = (dueDate: Date, now: Date): boolean => now.getTime() >= dueDate.getTime() + DAY_MS;

export const defaultDueDate = (saleDate: Date): Date => new Date(saleDate.getTime() + DEFAULT_CREDIT_TERM_DAYS * DAY_MS);

export function ageCustomerDebt(
  balance: number,
  charges: CreditCharge[],
  openedAt: Date | string,
  now: Date = new Date()
): CustomerDebtAging {
  const outstanding = round2(balance);
  const result: CustomerDebtAging = {
    outstanding: Math.max(0, outstanding),
    entries: [],
    overdueAmount: 0,
    oldestAgeDays: 0,
    nextDueDate: null,
    buckets: emptyBuckets(),
  };
  // Zero or negative balance (customer in credit): nothing to age.
  if (outstanding <= 0) return result;

  const newestFirst = [...charges].sort((a, b) => new Date(b.saleDate).getTime() - new Date(a.saleDate).getTime());
  let remaining = outstanding;
  const entries: OutstandingEntry[] = [];

  const push = (saleId: string | null, date: Date, explicitDue: Date | null, amount: number) => {
    const dueDate = explicitDue ?? defaultDueDate(date);
    const ageDays = daysBetween(date, now);
    entries.push({
      saleId,
      date,
      dueDate,
      hasExplicitDueDate: explicitDue !== null,
      amount,
      ageDays,
      bucket: bucketForAge(ageDays),
      overdue: isOverdue(dueDate, now),
    });
  };

  for (const sale of newestFirst) {
    if (remaining <= 0) break;
    const unpaid = round2(sale.totalAmount - sale.discount - sale.amountPaid);
    if (unpaid <= 0) continue;
    const allocated = Math.min(unpaid, remaining);
    remaining = round2(remaining - allocated);
    push(sale.id, new Date(sale.saleDate), sale.dueDate ? new Date(sale.dueDate) : null, allocated);
  }
  // Debt carried over from before the app, or from corrections: dated at the customer's creation.
  if (remaining > 0) push(null, new Date(openedAt), null, remaining);

  entries.sort((a, b) => a.date.getTime() - b.date.getTime());
  result.entries = entries;
  for (const e of entries) {
    result.buckets[e.bucket] = round2(result.buckets[e.bucket] + e.amount);
    if (e.overdue) result.overdueAmount = round2(result.overdueAmount + e.amount);
    if (!result.nextDueDate || e.dueDate < result.nextDueDate) result.nextDueDate = e.dueDate;
  }
  result.oldestAgeDays = entries[0]?.ageDays ?? 0;
  return result;
}

/** A collected repair left partly on credit, shaped like a credit sale so it ages and falls due the same way. */
export function repairCreditAsCharge(job: {
  id: string;
  collectedAt: Date | string | null;
  dueDate: Date | string | null;
  creditAmount: number;
  updatedAt: Date | string;
}): CreditCharge | null {
  if (!(job.creditAmount > 0)) return null;
  return {
    id: job.id,
    saleDate: job.collectedAt ?? job.updatedAt,
    dueDate: job.dueDate,
    totalAmount: job.creditAmount,
    discount: 0,
    amountPaid: 0,
  };
}

// ─── Customer input ─────────────────────────────────────────────────

/** Blank text → null (the email unique key must not collide on ""). */
export const blankToNull = (v: string | null | undefined): string | null => {
  const t = (v ?? "").trim();
  return t === "" ? null : t;
};

/** Exactly one Blink user holding the phone → link it; zero or several → no link. */
export const pickBlinkUser = (rows: { id: string }[]): string | null => (rows.length === 1 ? rows[0].id : null);

// ─── Statement ──────────────────────────────────────────────────────

export type StatementKind = "sale" | "repair" | "payment" | "write_off";

export interface StatementSource {
  id: string;
  kind: StatementKind;
  date: string;
  /** Positive = adds to what the customer owes; negative = reduces it. */
  amount: number;
  /** Sale receipt number, repair ticket number or the payment note. */
  ref: string | null;
}

export interface StatementLine extends StatementSource {
  /** Running balance after this line. */
  balance: number;
}

export interface Statement {
  opening_balance: number;
  closing_balance: number;
  total_charges: number;
  total_credits: number;
  lines: StatementLine[];
}

/**
 * Builds a statement over [from, to]. `currentBalance` is the stored balance:
 * whatever the entries do not explain (debt from before the app, corrections) is
 * folded into the opening balance so the closing figure always reconciles with
 * the customer's account.
 */
export function buildStatement(
  entries: StatementSource[],
  currentBalance: number,
  from?: string | null,
  to?: string | null
): Statement {
  const sorted = [...entries].sort((a, b) => new Date(a.date).getTime() - new Date(b.date).getTime());
  const explained = round2(sorted.reduce((s, e) => s + e.amount, 0));
  const carried = round2(currentBalance - explained);
  const fromMs = from ? new Date(from).getTime() : null;
  const toMs = to ? new Date(to).getTime() : null;

  let opening = carried;
  const inRange: StatementSource[] = [];
  for (const e of sorted) {
    const t = new Date(e.date).getTime();
    if (fromMs !== null && t < fromMs) opening = round2(opening + e.amount);
    else if (toMs !== null && t > toMs) continue;
    else inRange.push(e);
  }

  let running = opening;
  let charges = 0;
  let credits = 0;
  const lines = inRange.map((e) => {
    running = round2(running + e.amount);
    if (e.amount >= 0) charges = round2(charges + e.amount);
    else credits = round2(credits - e.amount);
    return { ...e, balance: running };
  });
  return { opening_balance: opening, closing_balance: running, total_charges: charges, total_credits: credits, lines };
}
