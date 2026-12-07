import { z } from "../openapi";
import { CASH_REASONS, MAX_CASH } from "../lib/pos-cash";

const dateTime = z
  .string()
  .refine((v) => !Number.isNaN(new Date(v).getTime()), "Invalid date")
  .openapi({ example: "2026-12-13T08:00:00.000Z" });
const note = z.string().trim().max(500).nullable().optional();
const id = z.string().uuid();

export const PosCashSummary = z
  .object({
    opening_float: z.number().min(0).max(MAX_CASH),
    cash_sales: z.number().min(0).max(MAX_CASH),
    cash_sales_count: z.number().int().min(0),
    credit_deposits: z.number().min(0).max(MAX_CASH),
    debt_payments: z.number().min(0).max(MAX_CASH),
    cash_in: z.number().min(0).max(MAX_CASH),
    cash_out: z.number().min(0).max(MAX_CASH),
    refunds_cash: z.number().min(0).max(MAX_CASH),
    card_sales: z.number().min(0).max(MAX_CASH),
    credit_sales: z.number().min(0).max(MAX_CASH),
    sales_count: z.number().int().min(0),
    expected_cash: z.number().min(-MAX_CASH).max(MAX_CASH),
  })
  .openapi("PosCashSummary");

export const PosCashSession = z
  .object({
    id: z.string(),
    device_id: z.string().nullable(),
    opened_at: z.string(),
    opened_by_staff_id: z.string().nullable(),
    opened_by_name: z.string().nullable(),
    opening_float: z.number(),
    open_note: z.string().nullable(),
    closed_at: z.string().nullable(),
    closed_by_staff_id: z.string().nullable(),
    closed_by_name: z.string().nullable(),
    counted_cash: z.number().nullable(),
    expected_cash: z.number().nullable(),
    difference: z.number().nullable(),
    summary: z.record(z.string(), z.number()).nullable(),
    close_note: z.string().nullable(),
  })
  .openapi("PosCashSession");

export const PosCashMovement = z
  .object({
    id: z.string(),
    session_id: z.string(),
    kind: z.enum(["in", "out"]),
    amount: z.number(),
    reason: z.enum(CASH_REASONS),
    note: z.string().nullable(),
    staff_id: z.string().nullable(),
    staff_name: z.string().nullable(),
    created_at: z.string(),
  })
  .openapi("PosCashMovement");

export const PosCashSessionResponse = z.object({ session: PosCashSession }).openapi("PosCashSessionResponse");
export const PosCashMovementResponse = z.object({ movement: PosCashMovement }).openapi("PosCashMovementResponse");
export const PosCashSessionDetail = z
  .object({ session: PosCashSession, movements: z.array(PosCashMovement) })
  .openapi("PosCashSessionDetail");
export const PosCashCurrent = z
  .object({ session: PosCashSession.nullable(), movements: z.array(PosCashMovement) })
  .openapi("PosCashCurrent");
export const PosCashSessionListItem = PosCashSession.extend({ cash_in: z.number(), cash_out: z.number() }).openapi("PosCashSessionListItem");
export const PosCashSessionList = z.object({ sessions: z.array(PosCashSessionListItem) }).openapi("PosCashSessionList");
export const PosCashError = z
  .object({ error: z.string(), code: z.string().optional(), session: PosCashSession.optional() })
  .openapi("PosCashError");

export const posCashOpenBody = z
  .object({
    id,
    device_id: id.nullable().optional(),
    opened_at: dateTime,
    opening_float: z.number().min(0).max(MAX_CASH),
    note,
  })
  .openapi("PosCashOpenBody");

export const posCashCloseBody = z
  .object({
    closed_at: dateTime,
    counted_cash: z.number().min(0).max(MAX_CASH),
    expected_cash: z.number().min(-MAX_CASH).max(MAX_CASH),
    summary: PosCashSummary,
    note,
  })
  .openapi("PosCashCloseBody");

export const posCashMovementBody = z
  .object({
    id,
    session_id: id,
    kind: z.enum(["in", "out"]),
    amount: z.number().positive().max(MAX_CASH),
    reason: z.enum(CASH_REASONS),
    note,
    created_at: dateTime,
  })
  .openapi("PosCashMovementBody");

export const posCashCurrentQuery = z.object({ device_id: id.optional() });
export const posCashListQuery = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(30),
  before: dateTime.optional(),
});
