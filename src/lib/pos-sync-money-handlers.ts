// Blink POS offline sync — the "daily money" operations. Each calls the same code as its online endpoint:
// the customer rules of pos-customer-write.ts, the SQL functions of 20261129121030_pos_customers.sql
// (void) and 20261208120000_pos_offline_money.sql (client-id variants), and the finance helpers of
// routes/pos/finance/shared.ts. The rules that need no database are in pos-sync-money.ts.
import type { z } from "zod";
import { CUSTOMER_COLUMNS, mapRpcError } from "../routes/pos/customers/shared";
import { categoryInStore, isForeignKey, isUnique, loadPeople, round2, toIso } from "../routes/pos/finance/shared";
import { customerColumns, customerDeleteVerdict, type CustomerFields } from "./pos-customer-write";
import { canonicalPersonName } from "./pos-finance";
import type { OpContext, OpHandler, OpOutcome } from "./pos-sync";
import { rpcErrorOutcome } from "./pos-sync-sales";
import { resolveAlias } from "./pos-sync-aliases";
import {
  CATEGORY_FIELDS,
  CUSTOMER_FIELDS,
  EXPENSE_FIELDS,
  INCOME_FIELDS,
  canDo,
  categoryCreateOutcome,
  categoryCreatePayload,
  categoryDeletePayload,
  categoryUpdatePayload,
  customerCreateOutcome,
  customerCreatePayload,
  customerDeletePayload,
  customerPaymentPayload,
  customerRemindPayload,
  customerUpdatePayload,
  customerVoidPayload,
  customerWriteOffPayload,
  deleteSkipped,
  editOutcome,
  expenseCreatePayload,
  expenseDeletePayload,
  expenseUpdatePayload,
  incomeCreatePayload,
  incomeDeletePayload,
  incomeUpdatePayload,
  normalizeCustomerFields,
  paymentOutcome,
  planDelete,
  rejection,
  runEdit,
  writeOffOutcome,
  type CategoryCreateResult,
  type CustomerCreateResult,
  type EditStore,
  type FieldKind,
  type PaymentResult,
} from "./pos-sync-money";
import { supabaseAdmin } from "./supabase";

// ─── Helpers shared with the finance handlers ───────────────────────────
export type Parsed<T> = { ok: true; data: T } | { ok: false; out: OpOutcome };

export function parse<S extends z.ZodTypeAny>(schema: S, payload: unknown): Parsed<z.infer<S>> {
  const r = schema.safeParse(payload);
  if (r.success) return { ok: true, data: r.data };
  return { ok: false, out: { status: "rejected", code: "invalid_payload", error: r.error.issues[0]?.message ?? "Invalid record." } };
}

/** null = allowed. A refused staff role is recorded in the review list (the owner sees what was attempted). */
export function gate(kind: string, ctx: OpContext): OpOutcome | null {
  return canDo(kind, ctx.staffRole, ctx.staffPermissions) ? null : rejection(kind, "pos_role_denied", "This staff member is not allowed to do this.");
}

const RPC_CODES = new Set([
  "customer_not_found",
  "payment_not_found",
  "already_voided",
  "amount_exceeds_balance",
  "reason_required",
  "invalid_amount",
  "id_conflict",
  "invalid_type",
]);

/** A SQL function's 'code[:detail]' error as a final refusal; null = not one of ours (retry later). */
export function rpcFailure(message: string | undefined | null): { code: string; message: string } | null {
  const code = (message ?? "").split(":")[0];
  if (!RPC_CODES.has(code)) return null;
  const mapped = mapRpcError(message ?? "");
  return { code, message: mapped.body.code === "rpc_failed" ? code : mapped.body.error };
}

/**
 * A SQL function refused. Its own 'code[:detail]' errors are final (rejected + review item); a data exception
 * (22xxx: the values can never be stored) is refused as `unrecordable`; anything else throws so the till retries.
 */
export function failed(kind: string, error: { code?: string; message?: string } | null, details: Record<string, unknown> = {}): OpOutcome {
  return rpcErrorOutcome(error, rpcFailure(error?.message), (k) => rejection(kind, k.code, k.message, details));
}

type Row = Record<string, unknown> & { updated_at: string };

// ─── Customers ───────────────────────────────────────────────────────────
const customerHandlers: Record<string, OpHandler> = {
  /** A customer made on a till. Merged into an existing one by email, or by phone + name (see the migration). */
  "customer.create": async (ctx, payload) => {
    const denied = gate("customer.create", ctx);
    if (denied) return denied;
    const parsed = parse(customerCreatePayload, payload);
    if (!parsed.ok) return parsed.out;
    const p = parsed.data;
    const cols = await customerColumns({ name: p.name, phone: p.phone ?? null, email: p.email ?? null, address: p.address ?? null, nif: p.nif ?? null, nis: p.nis ?? null, rc: p.rc ?? null, ai: p.ai ?? null, credit_limit: p.credit_limit ?? null });
    const { data, error } = await supabaseAdmin.rpc("pos_customer_create_offline", {
      p_store_id: ctx.storeId,
      p_customer_id: p.customer_id,
      p_name: cols.name,
      p_phone: cols.phone,
      p_email: cols.email,
      p_address: cols.address,
      p_credit_limit: cols.credit_limit,
      p_blink_user_id: cols.blink_user_id,
    });
    if (error || !data) return failed("customer.create", error, { name: p.name });
    const created = data as CustomerCreateResult;
    // The tax ids ride on a customer the till really created (not a replay, not one merged into an existing row).
    const tax = { nif: cols.nif, nis: cols.nis, rc: cols.rc, ai: cols.ai };
    if (!created.duplicate && !created.merged && Object.values(tax).some((v) => v != null)) {
      const up = await supabaseAdmin.from("pos_customers").update(tax).eq("id", created.customer_id).eq("store_id", ctx.storeId);
      if (up.error) throw new Error(up.error.message);
    }
    return customerCreateOutcome(created);
  },

  /** Field by field: a field is applied only if the server still has what the till saw (`base`). */
  "customer.update": async (ctx, payload) => {
    const denied = gate("customer.update", ctx);
    if (denied) return denied;
    const parsed = parse(customerUpdatePayload, payload);
    if (!parsed.ok) return parsed.out;
    const id = await resolveAlias(ctx.storeId, "customer", parsed.data.customer_id);
    const store: EditStore = {
      load: async () => {
        const { data, error } = await supabaseAdmin.from("pos_customers").select(CUSTOMER_COLUMNS).eq("id", id).eq("store_id", ctx.storeId).maybeSingle();
        if (error) throw new Error(error.message);
        return (data as Row | null) ?? null;
      },
      save: async (patch) => {
        const { error } = await supabaseAdmin
          .from("pos_customers")
          .update(await customerColumns(patch as CustomerFields))
          .eq("id", id)
          .eq("store_id", ctx.storeId);
        if (isUnique(error)) return { field: "email", reason: "email_taken" };
        if (error) throw new Error(error.message);
        return "ok";
      },
      touch: async () => {
        await supabaseAdmin.from("pos_customers").update({ updated_at: new Date().toISOString() }).eq("id", id).eq("store_id", ctx.storeId);
      },
    };
    const run = await runEdit(store, CUSTOMER_FIELDS, normalizeCustomerFields(parsed.data.changes), normalizeCustomerFields(parsed.data.base));
    return editOutcome("customer", id, run.state === "done" ? String(run.row.name ?? "") : "", run);
  },

  /** Only if nothing changed and the live rules allow it (no balance, no sales, no repairs). */
  "customer.delete": async (ctx, payload) => {
    const denied = gate("customer.delete", ctx);
    if (denied) return denied;
    const parsed = parse(customerDeletePayload, payload);
    if (!parsed.ok) return parsed.out;
    const id = await resolveAlias(ctx.storeId, "customer", parsed.data.customer_id);
    const { data: row, error } = await supabaseAdmin.from("pos_customers").select(CUSTOMER_COLUMNS).eq("id", id).eq("store_id", ctx.storeId).maybeSingle();
    if (error) throw new Error(error.message);
    if (!row) return { status: "applied", result: { deleted: false, already_gone: true } };
    const label = String((row as Row).name ?? "");
    const changed = planDelete(CUSTOMER_FIELDS, row as Row, normalizeCustomerFields(parsed.data.base));
    if (changed.length) return deleteSkipped("customer", id, label, "changed", changed);
    const verdict = await customerDeleteVerdict(ctx.storeId, id);
    if (!verdict.ok) {
      return verdict.code === "not_found" ? { status: "applied", result: { deleted: false, already_gone: true } } : deleteSkipped("customer", id, label, verdict.code);
    }
    const del = await supabaseAdmin.from("pos_customers").delete().eq("id", id).eq("store_id", ctx.storeId);
    if (del.error) throw new Error(del.error.message);
    return { status: "applied", result: { deleted: true } };
  },

  /** Money received. Always recorded; a balance below zero is flagged. */
  "customer.payment": async (ctx, payload) => {
    const denied = gate("customer.payment", ctx);
    if (denied) return denied;
    const parsed = parse(customerPaymentPayload, payload);
    if (!parsed.ok) return parsed.out;
    const p = parsed.data;
    const customerId = await resolveAlias(ctx.storeId, "customer", p.customer_id);
    const { data, error } = await supabaseAdmin.rpc("pos_record_customer_payment_offline", {
      p_store_id: ctx.storeId,
      p_customer_id: customerId,
      p_payment_id: p.payment_id,
      p_amount: p.amount,
      p_notes: p.notes ?? null,
      p_occurred_at: ctx.occurredAt,
      p_staff_id: ctx.staffId,
      p_actor_user_id: ctx.actorUserId,
    });
    if (error || !data) return failed("customer.payment", error, { amount: p.amount, customer_id: customerId });
    return paymentOutcome(data as PaymentResult, p.amount);
  },

  /** Debt forgiven: owner, manager, repair. Clamped to what is still owed. */
  "customer.writeoff": async (ctx, payload) => {
    const denied = gate("customer.writeoff", ctx);
    if (denied) return denied;
    const parsed = parse(customerWriteOffPayload, payload);
    if (!parsed.ok) return parsed.out;
    const p = parsed.data;
    const customerId = await resolveAlias(ctx.storeId, "customer", p.customer_id);
    const { data, error } = await supabaseAdmin.rpc("pos_write_off_customer_debt_offline", {
      p_store_id: ctx.storeId,
      p_customer_id: customerId,
      p_payment_id: p.payment_id,
      p_amount: p.amount,
      p_reason: p.reason,
      p_occurred_at: ctx.occurredAt,
      p_staff_id: ctx.staffId,
      p_actor_user_id: ctx.actorUserId,
    });
    if (error || !data) return failed("customer.writeoff", error, { amount: p.amount, customer_id: customerId });
    return writeOffOutcome(data as PaymentResult);
  },

  /** Void a payment or write-off with the live function; voiding twice is a success. */
  "customer.payment.void": async (ctx, payload) => {
    const denied = gate("customer.payment.void", ctx);
    if (denied) return denied;
    const parsed = parse(customerVoidPayload, payload);
    if (!parsed.ok) return parsed.out;
    const p = parsed.data;
    const { data, error } = await supabaseAdmin.rpc("pos_void_customer_payment", {
      p_store_id: ctx.storeId,
      p_payment_id: p.payment_id,
      p_reason: p.reason,
      p_staff_id: ctx.staffId,
      p_actor_user_id: ctx.actorUserId,
    });
    if (error?.message?.startsWith("already_voided")) return { status: "applied", result: { already_voided: true } };
    if (error || !data) return failed("customer.payment.void", error, { payment_id: p.payment_id });
    const row = (Array.isArray(data) ? data[0] : data) as { customer_id: string; balance: number };
    return { status: "applied", result: { customer_id: row.customer_id, balance: Number(row.balance) } };
  },

  /** "Reminded on …": the latest time wins. Sending the message is online-only and happens on the till. */
  "customer.remind": async (ctx, payload) => {
    const denied = gate("customer.remind", ctx);
    if (denied) return denied;
    const parsed = parse(customerRemindPayload, payload);
    if (!parsed.ok) return parsed.out;
    const id = await resolveAlias(ctx.storeId, "customer", parsed.data.customer_id);
    const { error } = await supabaseAdmin
      .from("pos_customers")
      .update({ last_reminded_at: ctx.occurredAt })
      .eq("id", id)
      .eq("store_id", ctx.storeId)
      .or(`last_reminded_at.is.null,last_reminded_at.lt."${ctx.occurredAt}"`);
    if (error) throw new Error(error.message);
    return { status: "applied", result: { customer_id: id } };
  },
};


// ─── Expenses and income (one shape, two tables) ────────────────────────
interface EntryCfg {
  type: "expense" | "income";
  table: "pos_expenses" | "pos_capital_entries";
  categoryTable: "pos_expense_categories" | "pos_income_categories";
  aliasEntity: "expense_category" | "income_category";
  idKey: "expense_id" | "income_id";
  textKey: "description" | "details";
  dateKey: "expense_date" | "entry_date";
  /** The column that holds the category id. */
  categoryCol: "category_id" | "income_category_id";
  fields: Record<string, FieldKind>;
  create: z.ZodTypeAny;
  update: z.ZodTypeAny;
  remove: z.ZodTypeAny;
}

const EXPENSE_CFG: EntryCfg = {
  type: "expense",
  table: "pos_expenses",
  categoryTable: "pos_expense_categories",
  aliasEntity: "expense_category",
  idKey: "expense_id",
  textKey: "description",
  dateKey: "expense_date",
  categoryCol: "category_id",
  fields: EXPENSE_FIELDS,
  create: expenseCreatePayload,
  update: expenseUpdatePayload,
  remove: expenseDeletePayload,
};
const INCOME_CFG: EntryCfg = {
  type: "income",
  table: "pos_capital_entries",
  categoryTable: "pos_income_categories",
  aliasEntity: "income_category",
  idKey: "income_id",
  textKey: "details",
  dateKey: "entry_date",
  categoryCol: "income_category_id",
  fields: INCOME_FIELDS,
  create: incomeCreatePayload,
  update: incomeUpdatePayload,
  remove: incomeDeletePayload,
};

/** A category id the till made may have been merged into another: follow the alias. */
async function withCategoryAlias(ctx: OpContext, cfg: EntryCfg, values: Record<string, unknown>): Promise<Record<string, unknown>> {
  return typeof values.category_id === "string"
    ? { ...values, category_id: await resolveAlias(ctx.storeId, cfg.aliasEntity, values.category_id) }
    : values;
}

/** The row as the edit rules see it: the category under its field name. */
const asFields = (cfg: EntryCfg, row: Record<string, unknown>): Row => ({ ...row, category_id: row[cfg.categoryCol] }) as unknown as Row;

function entryHandlers(cfg: EntryCfg): Record<string, OpHandler> {
  const selectCols = `id, ${cfg.categoryCol}, ${cfg.textKey}, amount, ${cfg.dateKey}, person_name, updated_at`;

  const load = async (ctx: OpContext, id: string): Promise<Row | null> => {
    const { data, error } = await supabaseAdmin.from(cfg.table).select(selectCols).eq("id", id).eq("store_id", ctx.storeId).maybeSingle();
    if (error) throw new Error(error.message);
    return data ? asFields(cfg, data as unknown as Record<string, unknown>) : null;
  };

  return {
    /** Always recorded (a fact), unless its category is gone. */
    [`${cfg.type}.create`]: async (ctx, payload) => {
      const kind = `${cfg.type}.create`;
      const denied = gate(kind, ctx);
      if (denied) return denied;
      const parsed = parse(cfg.create, payload);
      if (!parsed.ok) return parsed.out;
      const p = parsed.data as Record<string, any>;
      const id = p[cfg.idKey] as string;
      const categoryId = await resolveAlias(ctx.storeId, cfg.aliasEntity, p.category_id);
      if (!(await categoryInStore(cfg.categoryTable, ctx.storeId, categoryId))) {
        return rejection(kind, "category_not_found", "Category not found or access denied.", { amount: p.amount, text: p[cfg.textKey], date: p[cfg.dateKey] });
      }
      const { error } = await supabaseAdmin.from(cfg.table).insert({
        id,
        store_id: ctx.storeId,
        [cfg.categoryCol]: categoryId,
        [cfg.textKey]: p[cfg.textKey],
        amount: round2(p.amount),
        [cfg.dateKey]: toIso(p[cfg.dateKey]),
        person_name: canonicalPersonName(await loadPeople(ctx.storeId), p.person_name),
        staff_id: ctx.staffId,
        actor_user_id: ctx.actorUserId,
      });
      if (error?.code === "23505") {
        // The same id again: ours (a repeat) or another store's (refuse).
        const { data } = await supabaseAdmin.from(cfg.table).select("store_id").eq("id", id).maybeSingle();
        return data?.store_id === ctx.storeId
          ? { status: "applied", result: { id, duplicate: true } }
          : rejection(kind, "id_conflict", "This record id is already used.", {});
      }
      if (isForeignKey(error)) return rejection(kind, "category_not_found", "Category not found or access denied.", { amount: p.amount, text: p[cfg.textKey], date: p[cfg.dateKey] });
      if (error?.code?.startsWith("22")) return rejection(kind, "unrecordable", (error.message ?? "Value cannot be recorded.").slice(0, 200), { amount: p.amount, text: p[cfg.textKey], date: p[cfg.dateKey] });
      if (error) throw new Error(error.message);
      return { status: "applied", result: { id } };
    },

    [`${cfg.type}.update`]: async (ctx, payload) => {
      const kind = `${cfg.type}.update`;
      const denied = gate(kind, ctx);
      if (denied) return denied;
      const parsed = parse(cfg.update, payload);
      if (!parsed.ok) return parsed.out;
      const p = parsed.data as Record<string, any>;
      const id = p[cfg.idKey] as string;
      const store: EditStore = {
        load: () => load(ctx, id),
        check: async (patch) =>
          typeof patch.category_id === "string" && !(await categoryInStore(cfg.categoryTable, ctx.storeId, patch.category_id))
            ? { field: "category_id", reason: "category_missing" }
            : null,
        save: async (patch) => {
          const dbPatch: Record<string, unknown> = {};
          for (const [field, value] of Object.entries(patch)) {
            if (field === "category_id") dbPatch[cfg.categoryCol] = value;
            else if (field === "amount") dbPatch.amount = round2(Number(value));
            else if (field === cfg.dateKey) dbPatch[field] = toIso(String(value));
            else if (field === "person_name") dbPatch.person_name = canonicalPersonName(await loadPeople(ctx.storeId), String(value));
            else dbPatch[field] = value;
          }
          const { error } = await supabaseAdmin.from(cfg.table).update(dbPatch).eq("id", id).eq("store_id", ctx.storeId);
          if (error) throw new Error(error.message);
          return "ok";
        },
        touch: async () => {
          await supabaseAdmin.from(cfg.table).update({ updated_at: new Date().toISOString() }).eq("id", id).eq("store_id", ctx.storeId);
        },
      };
      const run = await runEdit(store, cfg.fields, await withCategoryAlias(ctx, cfg, p.changes), await withCategoryAlias(ctx, cfg, p.base));
      if (run.state === "done") {
        // Show category names, not ids, in the review item.
        const clash = run.plan.conflicts.find((c) => c.field === "category_id");
        if (clash) {
          const { data } = await supabaseAdmin.from(cfg.categoryTable).select("id, name").eq("store_id", ctx.storeId).in("id", [clash.mine, clash.theirs].filter((v): v is string => typeof v === "string"));
          const name = new Map((data ?? []).map((c) => [c.id as string, c.name as string]));
          clash.mine_label = name.get(String(clash.mine));
          clash.theirs_label = name.get(String(clash.theirs));
        }
      }
      return editOutcome(cfg.type, id, run.state === "done" ? String(run.row[cfg.textKey] ?? "") : "", run);
    },

    /** Only if the row is as the till saw it. */
    [`${cfg.type}.delete`]: async (ctx, payload) => {
      const kind = `${cfg.type}.delete`;
      const denied = gate(kind, ctx);
      if (denied) return denied;
      const parsed = parse(cfg.remove, payload);
      if (!parsed.ok) return parsed.out;
      const p = parsed.data as Record<string, any>;
      const id = p[cfg.idKey] as string;
      const row = await load(ctx, id);
      if (!row) return { status: "applied", result: { deleted: false, already_gone: true } };
      const label = String(row[cfg.textKey] ?? "");
      const changed = planDelete(cfg.fields, row, await withCategoryAlias(ctx, cfg, p.base));
      if (changed.length) return deleteSkipped(cfg.type, id, label, "changed", changed);
      const del = await supabaseAdmin.from(cfg.table).delete().eq("id", id).eq("store_id", ctx.storeId);
      if (del.error) throw new Error(del.error.message);
      return { status: "applied", result: { deleted: true } };
    },
  };
}

// ─── Categories ──────────────────────────────────────────────────────────
const categoryTable = (type: "expense" | "income") => (type === "expense" ? "pos_expense_categories" : "pos_income_categories");
const categoryEntity = (type: "expense" | "income") => (type === "expense" ? "expense_category" : "income_category");

const categoryHandlers: Record<string, OpHandler> = {
  /** A name that already exists is merged into it (the till's id becomes an alias). */
  "finance_category.create": async (ctx, payload) => {
    const denied = gate("finance_category.create", ctx);
    if (denied) return denied;
    const parsed = parse(categoryCreatePayload, payload);
    if (!parsed.ok) return parsed.out;
    const p = parsed.data;
    const { data, error } = await supabaseAdmin.rpc("pos_finance_category_create_offline", {
      p_store_id: ctx.storeId,
      p_type: p.type,
      p_category_id: p.category_id,
      p_name: p.name,
    });
    if (error || !data) return failed("finance_category.create", error, { name: p.name });
    return categoryCreateOutcome(data as CategoryCreateResult, p.name);
  },

  "finance_category.update": async (ctx, payload) => {
    const denied = gate("finance_category.update", ctx);
    if (denied) return denied;
    const parsed = parse(categoryUpdatePayload, payload);
    if (!parsed.ok) return parsed.out;
    const p = parsed.data;
    const table = categoryTable(p.type);
    const id = await resolveAlias(ctx.storeId, categoryEntity(p.type), p.category_id);
    const store: EditStore = {
      load: async () => {
        const { data, error } = await supabaseAdmin.from(table).select("id, name, updated_at").eq("id", id).eq("store_id", ctx.storeId).maybeSingle();
        if (error) throw new Error(error.message);
        return (data as Row | null) ?? null;
      },
      save: async (patch) => {
        const { error } = await supabaseAdmin.from(table).update({ name: patch.name }).eq("id", id).eq("store_id", ctx.storeId);
        if (isUnique(error)) return { field: "name", reason: "name_taken" };
        if (error) throw new Error(error.message);
        return "ok";
      },
      touch: async () => {
        await supabaseAdmin.from(table).update({ updated_at: new Date().toISOString() }).eq("id", id).eq("store_id", ctx.storeId);
      },
    };
    const run = await runEdit(store, CATEGORY_FIELDS, p.changes as Record<string, unknown>, p.base as Record<string, unknown>);
    return editOutcome(categoryEntity(p.type), id, run.state === "done" ? String(run.row.name ?? "") : "", run);
  },

  "finance_category.delete": async (ctx, payload) => {
    const denied = gate("finance_category.delete", ctx);
    if (denied) return denied;
    const parsed = parse(categoryDeletePayload, payload);
    if (!parsed.ok) return parsed.out;
    const p = parsed.data;
    const table = categoryTable(p.type);
    const entity = categoryEntity(p.type);
    const id = await resolveAlias(ctx.storeId, entity, p.category_id);
    const { data: row, error } = await supabaseAdmin.from(table).select("id, name").eq("id", id).eq("store_id", ctx.storeId).maybeSingle();
    if (error) throw new Error(error.message);
    if (!row) return { status: "applied", result: { deleted: false, already_gone: true } };
    const changed = planDelete(CATEGORY_FIELDS, row as Record<string, unknown>, p.base as Record<string, unknown>);
    if (changed.length) return deleteSkipped(entity, id, String(row.name), "changed", changed);
    const del = await supabaseAdmin.from(table).delete().eq("id", id).eq("store_id", ctx.storeId);
    if (isForeignKey(del.error)) return deleteSkipped(entity, id, String(row.name), "in_use");
    if (del.error) throw new Error(del.error.message);
    return { status: "applied", result: { deleted: true } };
  },
};

export const MONEY_HANDLERS: Record<string, OpHandler> = {
  ...customerHandlers,
  ...entryHandlers(EXPENSE_CFG),
  ...entryHandlers(INCOME_CFG),
  ...categoryHandlers,
};
