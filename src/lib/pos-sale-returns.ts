// Partial returns of a till sale — the rules, kept pure and unit-tested (pos-sale-returns.test.ts).
//
// THE SQL IS AUTHORITATIVE. The amounts that are stored, the stock that goes back and the customer balance that
// changes are decided by `pos_return_sale_items` (supabase/migrations/20261213130000_pos_sale_returns.sql). This
// module is its twin: the route uses it only to check the body early and build the 400 messages, and the till
// (safwanPos src/lib/sale-return.ts) mirrors it for the refund PREVIEW. Whatever the server answers is the truth.
//
// Rules (same as the SQL, in integer cents so there is no float drift):
//   line amount  = round(quantity x unit price, 2), then x (1 - discount / total_amount) rounded to 2 decimals
//                  (total_amount is BEFORE the whole-sale discount; no reduction when discount or total is 0)
//   cap          = the sum of all returns of a sale never exceeds total_amount - discount; the return that takes the
//                  last open unit lands exactly on the remainder (cent drift goes to its last line)
//   credit sale  = the debt still owed for THIS sale is max(0, final - amount_paid - earlier returns);
//                  refund_credit = min(amount, that, max(customer balance, 0)); refund_cash = the rest
//   other sales  = refund_cash = amount
//   packs        = pack lines cannot be partly returned (error pack_line)

export const POS_RETURN_REASONS = ["customer_return", "wrong_items", "damaged", "other"] as const;
export type PosReturnReason = (typeof POS_RETURN_REASONS)[number];

export type ReturnErrorCode = "invalid_line" | "over_return" | "pack_line" | "invalid_reason";

export class PosReturnError extends Error {
  constructor(
    public code: ReturnErrorCode,
    message: string
  ) {
    super(message);
  }
}

export interface ReturnSale {
  total_amount: number;
  discount: number;
  amount_paid: number;
  payment_type: "cash" | "card" | "credit";
  /** The sale still has a customer (customer_id not null) and that customer row exists. */
  has_customer: boolean;
  /** Σ amount of the earlier returns (pos_sales.returned_amount). */
  returned_amount: number;
}

export interface ReturnSaleItem {
  id: string;
  title: string;
  quantity: number;
  price: number;
  returned_quantity: number;
  is_pack: boolean;
}

export interface RequestedLine {
  sale_item_id: string;
  quantity: number;
}

export interface PlannedLine {
  sale_item_id: string;
  title: string;
  quantity: number;
  unit_price: number;
  amount: number;
}

export interface ReturnPlan {
  lines: PlannedLine[];
  amount: number;
  refund_cash: number;
  refund_credit: number;
  /** null: the sale is not a credit sale with a customer. */
  balance_after: number | null;
  /** The sale has nothing left to return after this return. */
  fully_returned: boolean;
}

/** Money -> integer cents (half away from zero, like Postgres round()). */
const cents = (v: number) => {
  const c = Math.round(Math.abs(v) * 100 + 1e-6);
  return v < 0 ? -c : c;
};
const fromCents = (c: number | bigint) => Number(c) / 100;
const qty3 = (q: number) => Math.round((q + Number.EPSILON) * 1000) / 1000;

/** Half-up integer division of non-negative BigInts (numeric `round()` in Postgres rounds half away from zero). */
const divRound = (a: bigint, b: bigint) => (2n * a + b) / (2n * b);

/** One line's refund: round(qty x price, 2) shared out by the whole-sale discount, in cents. */
export function lineAmount(quantity: number, unitPrice: number, total: number, discount: number): number {
  const gross = Math.round(quantity * unitPrice * 100 + 1e-6);
  const totalC = cents(total);
  const discC = cents(discount);
  if (discC <= 0 || totalC <= 0) return fromCents(gross);
  const finalC = Math.max(totalC - discC, 0);
  return fromCents(divRound(BigInt(gross) * BigInt(finalC), BigInt(totalC)));
}

/** Quantity of a sale line that can still be returned. */
export function returnableQuantity(item: Pick<ReturnSaleItem, "quantity" | "returned_quantity" | "is_pack">): number {
  return item.is_pack ? 0 : Math.max(qty3(item.quantity - item.returned_quantity), 0);
}

/** Money still returnable on the sale (final amount minus earlier returns). */
export function returnableAmount(sale: Pick<ReturnSale, "total_amount" | "discount" | "returned_amount">): number {
  return fromCents(Math.max(cents(sale.total_amount) - cents(sale.discount) - cents(sale.returned_amount), 0));
}

/**
 * Plan a return exactly as `pos_return_sale_items` would compute it. Throws PosReturnError with the SQL's codes.
 * `customerBalance` is the customer's current balance (ignored unless a credit sale with a customer).
 */
export function planReturn(sale: ReturnSale, items: ReturnSaleItem[], requested: RequestedLine[], customerBalance: number): ReturnPlan {
  if (!requested.length) throw new PosReturnError("invalid_line", "Pick at least one item to return.");

  // Same quantity of the same sale line twice = one line, in id order (the SQL groups and orders the same way).
  const byItem = new Map<string, number>();
  for (const l of requested) {
    if (!Number.isFinite(l.quantity) || qty3(l.quantity) <= 0) throw new PosReturnError("invalid_line", "The returned quantity must be greater than zero.");
    byItem.set(l.sale_item_id, qty3((byItem.get(l.sale_item_id) ?? 0) + l.quantity));
  }

  const finalC = cents(sale.total_amount) - cents(sale.discount);
  const lines: PlannedLine[] = [];
  const returnedNow = new Map<string, number>();
  let amountC = 0;
  for (const id of [...byItem.keys()].sort()) {
    const item = items.find((i) => i.id === id);
    if (!item) throw new PosReturnError("invalid_line", "One of the items is not part of this sale.");
    if (item.is_pack) throw new PosReturnError("pack_line", "A pack cannot be partly returned. Cancel the whole sale instead.");
    const quantity = byItem.get(id) as number;
    if (quantity > returnableQuantity(item)) {
      throw new PosReturnError("over_return", `You cannot return more than was sold (${returnableQuantity(item)} left to return of "${item.title}").`);
    }
    const amount = lineAmount(quantity, item.price, sale.total_amount, sale.discount);
    amountC += cents(amount);
    returnedNow.set(id, quantity);
    lines.push({ sale_item_id: id, title: item.title, quantity, unit_price: item.price, amount });
  }

  // Cap + exact landing on the last open unit.
  const roomC = Math.max(finalC - cents(sale.returned_amount), 0);
  const open = items.some((i) => qty3(i.quantity - i.returned_quantity - (returnedNow.get(i.id) ?? 0)) > 0);
  const targetC = open ? Math.min(amountC, roomC) : roomC;
  const adjustC = targetC - amountC;
  if (adjustC !== 0) {
    const last = lines[lines.length - 1];
    const newLastC = Math.max(cents(last.amount) + adjustC, 0);
    amountC += newLastC - cents(last.amount);
    last.amount = fromCents(newLastC);
  }
  const amount = fromCents(amountC);

  let credit = 0;
  let balanceAfter: number | null = null;
  if (sale.payment_type === "credit" && sale.has_customer) {
    const debtC = Math.max(finalC - cents(sale.amount_paid) - cents(sale.returned_amount), 0);
    const balanceC = Math.max(cents(customerBalance), 0);
    const creditC = Math.min(amountC, debtC, balanceC);
    credit = fromCents(creditC);
    balanceAfter = fromCents(cents(customerBalance) - creditC);
  }
  return { lines, amount, refund_cash: fromCents(amountC - cents(credit)), refund_credit: credit, balance_after: balanceAfter, fully_returned: !open };
}
