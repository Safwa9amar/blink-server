import { z } from "../openapi";

const ts = z.string();
/** ISO timestamp or `YYYY-MM-DD`. */
const dateInput = z
  .string()
  .refine((v) => !Number.isNaN(new Date(v).getTime()), "Invalid date")
  .openapi({ example: "2026-11-29" });
const amount = z.number().positive("Amount must be a positive number").max(999_999_999);
const personName = z.string().trim().min(1, "Name is required").max(60);
const categoryName = z.string().trim().min(1, "Category name is required").max(80);

export const PosFinanceCategory = z
  .object({ id: z.string(), name: z.string(), created_at: ts, updated_at: ts })
  .openapi("PosFinanceCategory");
export const PosFinanceCategoryBrief = z.object({ id: z.string(), name: z.string() }).openapi("PosFinanceCategoryBrief");
export const PosFinanceCategoryList = z.object({ categories: z.array(PosFinanceCategory) }).openapi("PosFinanceCategoryList");
export const PosFinanceCategoryResponse = z.object({ category: PosFinanceCategory }).openapi("PosFinanceCategoryResponse");
export const posFinanceCategoryBody = z.object({ name: categoryName }).openapi("PosFinanceCategoryBody");

// ─── Expenses ───────────────────────────────────────────────────────
export const PosExpense = z
  .object({
    id: z.string(),
    category_id: z.string(),
    category: PosFinanceCategoryBrief.nullable(),
    description: z.string(),
    amount: z.number(),
    expense_date: ts,
    person_name: z.string().nullable(),
    staff_id: z.string().nullable(),
    created_at: ts,
    updated_at: ts,
  })
  .openapi("PosExpense");
export const PosExpenseList = z.object({ expenses: z.array(PosExpense) }).openapi("PosExpenseList");
export const PosExpenseResponse = z.object({ expense: PosExpense }).openapi("PosExpenseResponse");
export const posExpenseBody = z
  .object({
    description: z.string().trim().min(1, "Description is required").max(500),
    amount,
    expense_date: dateInput,
    category_id: z.string().uuid("Category is required"),
    person_name: personName,
  })
  .openapi("PosExpenseBody");

// ─── Income (capital entries) ───────────────────────────────────────
export const PosIncomeEntry = z
  .object({
    id: z.string(),
    category_id: z.string(),
    category: PosFinanceCategoryBrief.nullable(),
    details: z.string(),
    amount: z.number(),
    entry_date: ts,
    person_name: z.string().nullable(),
    staff_id: z.string().nullable(),
    created_at: ts,
    updated_at: ts,
  })
  .openapi("PosIncomeEntry");
export const PosIncomeEntryList = z.object({ entries: z.array(PosIncomeEntry) }).openapi("PosIncomeEntryList");
export const PosIncomeEntryResponse = z.object({ entry: PosIncomeEntry }).openapi("PosIncomeEntryResponse");
export const posIncomeEntryBody = z
  .object({
    details: z.string().trim().min(1, "Details are required").max(500),
    amount,
    entry_date: dateInput,
    category_id: z.string().uuid("Category is required"),
    person_name: personName,
  })
  .openapi("PosIncomeEntryBody");

// ─── People ─────────────────────────────────────────────────────────
export const PosPersonTotals = z
  .object({ name: z.string(), put_in: z.number(), taken_out: z.number() })
  .openapi("PosPersonTotals");
export const PosPeopleResponse = z.object({ people: z.array(PosPersonTotals) }).openapi("PosPeopleResponse");
