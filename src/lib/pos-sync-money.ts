// Blink POS offline sync — the "daily money" operations: payloads, who may do what, the field-by-field
// edit rules, and which review items a result raises. No I/O: the handlers are in pos-sync-money-handlers.ts.
import { z } from "zod";
import type { PosStaffRole } from "./pos-auth";
import { keyAllowed, type PermissionKey, type Permissions } from "./pos-permissions";
import type { OpIssue, OpOutcome } from "./pos-sync";
import { blankToNull, round2 } from "./pos-customers";
import {
  posCustomerBodySchema,
  posCustomerPatchSchema,
  posCustomerPaymentBodySchema,
  posCustomerVoidBodySchema,
  posCustomerWriteOffBodySchema,
} from "../validators/pos-customers";
import { posExpenseBody, posFinanceCategoryBody, posIncomeEntryBody } from "../validators/pos-finance";

const uuid = z.string().uuid();

// ─── Payloads (the live form rules plus the ids the till made) ──────────
/** The values of the edited fields as the till last saw them. */
const profileBase = z.object({
  name: z.string().nullish(),
  phone: z.string().nullish(),
  email: z.string().nullish(),
  address: z.string().nullish(),
  nif: z.string().nullish(),
  nis: z.string().nullish(),
  rc: z.string().nullish(),
  ai: z.string().nullish(),
  credit_limit: z.number().nullish(),
});
export const customerCreatePayload = posCustomerBodySchema.extend({ customer_id: uuid });
export const customerUpdatePayload = z.object({ customer_id: uuid, changes: posCustomerPatchSchema, base: profileBase });
export const customerDeletePayload = z.object({ customer_id: uuid, base: profileBase });
export const customerPaymentPayload = posCustomerPaymentBodySchema.extend({ payment_id: uuid, customer_id: uuid });
export const customerWriteOffPayload = posCustomerWriteOffBodySchema.extend({ payment_id: uuid, customer_id: uuid });
export const customerVoidPayload = posCustomerVoidBodySchema.extend({ payment_id: uuid });
export const customerRemindPayload = z.object({ customer_id: uuid });

const expenseBase = z.object({
  description: z.string().nullish(),
  amount: z.number().nullish(),
  expense_date: z.string().nullish(),
  category_id: z.string().nullish(),
  person_name: z.string().nullish(),
});
export const expenseCreatePayload = posExpenseBody.extend({ expense_id: uuid });
export const expenseUpdatePayload = z.object({ expense_id: uuid, changes: posExpenseBody.partial(), base: expenseBase });
export const expenseDeletePayload = z.object({ expense_id: uuid, base: expenseBase });

const incomeBase = z.object({
  details: z.string().nullish(),
  amount: z.number().nullish(),
  entry_date: z.string().nullish(),
  category_id: z.string().nullish(),
  person_name: z.string().nullish(),
});
export const incomeCreatePayload = posIncomeEntryBody.extend({ income_id: uuid });
export const incomeUpdatePayload = z.object({ income_id: uuid, changes: posIncomeEntryBody.partial(), base: incomeBase });
export const incomeDeletePayload = z.object({ income_id: uuid, base: incomeBase });

const categoryType = z.enum(["expense", "income"]);
const categoryBase = z.object({ name: z.string().nullish() });
export const categoryCreatePayload = posFinanceCategoryBody.extend({ type: categoryType, category_id: uuid });
export const categoryUpdatePayload = z.object({ type: categoryType, category_id: uuid, changes: posFinanceCategoryBody.partial(), base: categoryBase });
export const categoryDeletePayload = z.object({ type: categoryType, category_id: uuid, base: categoryBase });

// ─── Who may do what (the gates of the online routes) ───────────────────
// Each kind is gated by the permission of the online route it mirrors (lib/pos-permissions.ts POS_ROUTES): a staff member's
// explicit override wins, otherwise `base` (the roles the old fixed gate listed), otherwise the key's role default.
const MANAGER_ONLY: readonly PosStaffRole[] = ["manager"];
const GATES: Record<string, { key: PermissionKey; base?: readonly PosStaffRole[] }> = {
  "customer.create": { key: "customers" },
  "customer.update": { key: "customers" },
  "customer.delete": { key: "customers" },
  "customer.payment": { key: "debts" },
  "customer.remind": { key: "debts" },
  "customer.writeoff": { key: "expenses" },
  "customer.payment.void": { key: "expenses" },
  "expense.create": { key: "expenses" },
  "expense.update": { key: "expenses" },
  "expense.delete": { key: "expenses", base: MANAGER_ONLY },
  "income.create": { key: "expenses" },
  "income.update": { key: "expenses" },
  "income.delete": { key: "expenses" },
  "finance_category.create": { key: "expenses" },
  "finance_category.update": { key: "expenses" },
  "finance_category.delete": { key: "expenses" },
};

/** `role` null = the owner, who always passes. An unknown kind is refused. `permissions` = the author's current overrides. */
export function canDo(kind: string, role: PosStaffRole | null, permissions?: Permissions | null): boolean {
  const gate = GATES[kind];
  if (!gate) return false;
  if (role === null) return true;
  return keyAllowed({ role, permissions }, { kind: "key", key: gate.key, ...(gate.base ? { base: gate.base } : {}) });
}

// ─── Field-by-field edits ───────────────────────────────────────────────
export type FieldKind = "text" | "money" | "date" | "id";
export const CUSTOMER_FIELDS: Record<string, FieldKind> = { name: "text", phone: "text", email: "text", address: "text", nif: "text", nis: "text", rc: "text", ai: "text", credit_limit: "money" };
export const EXPENSE_FIELDS: Record<string, FieldKind> = { description: "text", amount: "money", expense_date: "date", category_id: "id", person_name: "text" };
export const INCOME_FIELDS: Record<string, FieldKind> = { details: "text", amount: "money", entry_date: "date", category_id: "id", person_name: "text" };
export const CATEGORY_FIELDS: Record<string, FieldKind> = { name: "text" };

const isBlank = (v: unknown) => v === null || v === undefined || (typeof v === "string" && v.trim() === "");

/** Equal as the database would see it: money to the cent, dates as instants, blank = null. */
export function sameValue(kind: FieldKind, a: unknown, b: unknown): boolean {
  if (isBlank(a) || isBlank(b)) return isBlank(a) && isBlank(b);
  switch (kind) {
    case "money":
      return Math.round(Number(a) * 100) === Math.round(Number(b) * 100);
    case "date":
      return Date.parse(String(a)) === Date.parse(String(b));
    case "text":
      return String(a).trim() === String(b).trim();
    default:
      return String(a) === String(b);
  }
}

export interface FieldConflict {
  field: string;
  mine: unknown;
  theirs: unknown;
  base: unknown;
  /** Why a value could not be stored (`email_taken`, `name_taken`, `category_missing`); absent = the server value changed. */
  reason?: string;
  mine_label?: string;
  theirs_label?: string;
}
export interface EditPlan {
  patch: Record<string, unknown>;
  applied: string[];
  conflicts: FieldConflict[];
}

/** Which of the till's changes can be applied: a field only when the server still has what the till saw. */
export function planEdit(fields: Record<string, FieldKind>, current: Record<string, unknown>, base: Record<string, unknown>, changes: Record<string, unknown>): EditPlan {
  const plan: EditPlan = { patch: {}, applied: [], conflicts: [] };
  for (const [field, mine] of Object.entries(changes)) {
    const kind = fields[field];
    if (!kind || mine === undefined) continue;
    if (sameValue(kind, current[field], mine)) plan.applied.push(field);
    else if (sameValue(kind, current[field], base[field])) {
      plan.patch[field] = mine;
      plan.applied.push(field);
    } else plan.conflicts.push({ field, mine, theirs: current[field] ?? null, base: base[field] ?? null });
  }
  return plan;
}

/** The fields (among those the till sent) that changed on the server since the till saw them. */
export function planDelete(fields: Record<string, FieldKind>, current: Record<string, unknown>, base: Record<string, unknown>): string[] {
  return Object.entries(fields)
    .filter(([field, kind]) => field in base && !sameValue(kind, current[field], base[field]))
    .map(([field]) => field);
}

export interface EditStore {
  load(): Promise<(Record<string, unknown> & { updated_at: string }) | null>;
  /** Write the patch. A value the database refuses (unique key) comes back as `{ field, reason }`. */
  save(patch: Record<string, unknown>): Promise<"ok" | { field: string; reason: string }>;
  /** Look at the patch before writing (a category that no longer exists). null = fine. */
  check?(patch: Record<string, unknown>): Promise<{ field: string; reason: string } | null>;
  /** Move the row's updated_at so every till re-reads it (after a clash that changed nothing). */
  touch(): Promise<void>;
}
export type EditRun = { state: "missing" } | { state: "done"; plan: EditPlan; row: Record<string, unknown> };

export async function runEdit(store: EditStore, fields: Record<string, FieldKind>, changes: Record<string, unknown>, base: Record<string, unknown>): Promise<EditRun> {
  const blocked: FieldConflict[] = [];
  const remaining = { ...changes };
  for (let attempt = 0; attempt < 4; attempt++) {
    const row = await store.load();
    if (!row) return { state: "missing" };
    const plan = planEdit(fields, row, base, remaining);
    plan.conflicts.push(...blocked);
    if (Object.keys(plan.patch).length === 0) {
      if (plan.conflicts.length) await store.touch();
      return { state: "done", plan, row };
    }
    const refused = (await store.check?.(plan.patch)) ?? (await store.save(plan.patch));
    if (refused === "ok") return { state: "done", plan, row: { ...row, ...plan.patch } };
    // This one value cannot be stored: set it aside and try the others.
    blocked.push({ field: refused.field, mine: remaining[refused.field], theirs: row[refused.field] ?? null, base: base[refused.field] ?? null, reason: refused.reason });
    delete remaining[refused.field];
  }
  throw new Error("edit_not_settled");
}

/** What the live PATCH /pos/customers/{id} writes: blank to null, name trimmed, limit rounded. */
export function normalizeCustomerFields(f: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (typeof f.name === "string") out.name = f.name.trim();
  for (const key of ["phone", "email", "address", "nif", "nis", "rc", "ai"] as const) {
    if (f[key] !== undefined) out[key] = blankToNull(f[key] as string | null);
  }
  if (f.credit_limit !== undefined) out.credit_limit = f.credit_limit === null ? null : round2(Number(f.credit_limit));
  return out;
}

// ─── Outcomes ────────────────────────────────────────────────────────────
/**
 * An operation that cannot be recorded. It goes to the review list as the same `operation_refused` item every
 * refused operation gets (runOps adds `occurred_at`), plus what was lost (amount, customer, text…) in `details`.
 */
export function rejection(opKind: string, code: string, message: string, details: Record<string, unknown> = {}): OpOutcome {
  return {
    status: "rejected",
    code,
    error: message,
    issues: [{ kind: "operation_refused", severity: "rejected", details: { op_kind: opKind, code, error: message, ...details } }],
  };
}

const outcome = (result: unknown, issues: OpIssue[]): OpOutcome => ({
  status: issues.some((i) => i.severity === "review") ? "review" : "applied",
  result,
  issues,
});

export interface CustomerCreateResult {
  customer_id: string;
  customer_name?: string;
  client_id?: string;
  created?: boolean;
  merged?: boolean;
  duplicate?: boolean;
  same_phone_as?: string | null;
  same_phone_name?: string | null;
}
export function customerCreateOutcome(r: CustomerCreateResult): OpOutcome {
  const result = { customer_id: r.customer_id, ...(r.client_id ? { client_id: r.client_id } : {}) };
  if (r.duplicate) return outcome(result, []);
  const issues: OpIssue[] = [];
  if (r.merged) issues.push({ kind: "customer_merged", severity: "info", details: { client_id: r.client_id, customer_id: r.customer_id, name: r.customer_name ?? "" } });
  if (r.same_phone_as) {
    issues.push({ kind: "customer_same_phone", severity: "info", details: { customer_id: r.customer_id, name: r.customer_name ?? "", other_id: r.same_phone_as, other_name: r.same_phone_name ?? "" } });
  }
  return outcome(result, issues);
}

export interface PaymentResult {
  payment_id: string | null;
  customer_id: string;
  customer_name?: string;
  balance_before?: number;
  balance: number;
  duplicate: boolean;
  requested?: number;
  applied?: number;
  clamped?: boolean;
  nothing_to_forgive?: boolean;
}
export function paymentOutcome(r: PaymentResult, amount: number): OpOutcome {
  const result = { payment_id: r.payment_id, customer_id: r.customer_id, balance: r.balance };
  if (r.duplicate) return outcome(result, []);
  const issues: OpIssue[] = [];
  if (r.balance < 0) {
    issues.push({ kind: "balance_negative", severity: "review", details: { customer_id: r.customer_id, name: r.customer_name ?? "", amount, balance_before: r.balance_before ?? null, balance: r.balance } });
  }
  return outcome(result, issues);
}

export function writeOffOutcome(r: PaymentResult): OpOutcome {
  const result = { payment_id: r.payment_id, customer_id: r.customer_id, balance: r.balance, applied: r.applied ?? 0 };
  if (r.duplicate) return outcome(result, []);
  const issues: OpIssue[] = [];
  const who = { customer_id: r.customer_id, name: r.customer_name ?? "" };
  if (r.nothing_to_forgive) issues.push({ kind: "writeoff_not_needed", severity: "info", details: { ...who, asked: r.requested ?? 0 } });
  else if (r.clamped) issues.push({ kind: "writeoff_clamped", severity: "review", details: { ...who, asked: r.requested ?? 0, applied: r.applied ?? 0, balance_before: r.balance_before ?? null } });
  return outcome(result, issues);
}

export interface CategoryCreateResult {
  category_id: string;
  client_id?: string;
  created?: boolean;
  merged?: boolean;
  duplicate?: boolean;
}
export function categoryCreateOutcome(r: CategoryCreateResult, name: string): OpOutcome {
  const result = { category_id: r.category_id, ...(r.client_id ? { client_id: r.client_id } : {}) };
  if (r.duplicate || !r.merged) return outcome(result, []);
  return outcome(result, [{ kind: "category_merged", severity: "info", details: { client_id: r.client_id, category_id: r.category_id, name } }]);
}

/** What an edit did. `changes` are the till's values; a clash goes to the review list with both. */
export function editOutcome(entity: string, id: string, label: string, run: EditRun): OpOutcome {
  if (run.state === "missing") return rejection(`${entity}.update`, "not_found", "This record no longer exists.", { entity, id, label });
  const result = { applied: run.plan.applied };
  if (!run.plan.conflicts.length) return outcome(result, []);
  return outcome(result, [{ kind: "edit_conflict", severity: "review", details: { entity, id, label, fields: run.plan.conflicts } }]);
}

/** A delete that was not carried out (the row changed, or a business rule says no). */
export function deleteSkipped(entity: string, id: string, label: string, reason: "changed" | "has_balance" | "has_history" | "in_use", fields: string[] = []): OpOutcome {
  return outcome({ deleted: false, reason }, [{ kind: "delete_skipped", severity: "review", details: { entity, id, label, reason, fields } }]);
}
