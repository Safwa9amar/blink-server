// Staff actions on a Blink Cash transaction: cancel a stuck one, approve /
// reject an electronic request under review, reverse a completed one. The money
// moves inside the SQL functions (blink_cash_*); the logic (errors, audit, rider
// notification) is lib/blink-cash-staff-actions.ts, shared with the staff MCP
// tools. Tagged admin-* so orval skips it.
import { approveTxn, cancelTxn, rejectTxn, reverseTxn } from "../../lib/blink-cash-staff-actions";
import { bearer, createRoute, errorResponses, json, router } from "../../openapi";
import {
  ApproveTransactionBody,
  ReasonBody,
  StaffTransactionResponse,
  TransactionIdParam,
} from "../../validators/blink-cash-admin";
import { staff } from "./admin-shared";

const app = router();

const TAG = ["admin-blink-cash"];

const responses = {
  200: json(StaffTransactionResponse),
  400: errorResponses[400],
  401: errorResponses[401],
  403: errorResponses[403],
  404: errorResponses[404],
  409: errorResponses[409],
} as const;

// ─── Cancel a stuck pending / review transaction ─────────────────────
app.openapi(
  createRoute({
    method: "post",
    path: "/admin/transactions/{id}/cancel",
    operationId: "cancelBlinkCashTransactionAdmin",
    tags: TAG,
    security: bearer,
    middleware: [staff] as const,
    request: { params: TransactionIdParam, body: { ...json(ReasonBody), required: true } },
    responses,
  }),
  async (c) => {
    const { id } = c.req.valid("param");
    const { reason } = c.req.valid("json");
    const r = await cancelTxn(c.get("user").id, id, reason);
    if (!r.ok) return r.status === 404 ? c.json(r.body, 404) : c.json(r.body, 409);
    return c.json({ transaction: r.transaction }, 200);
  }
);

// ─── Electronic review: approve / reject ─────────────────────────────
app.openapi(
  createRoute({
    method: "post",
    path: "/admin/transactions/{id}/approve",
    operationId: "approveBlinkCashTransactionAdmin",
    tags: TAG,
    security: bearer,
    middleware: [staff] as const,
    request: { params: TransactionIdParam, body: { ...json(ApproveTransactionBody), required: true } },
    responses,
  }),
  async (c) => {
    const { id } = c.req.valid("param");
    const { reference } = c.req.valid("json");
    const r = await approveTxn(c.get("user").id, id, reference);
    if (!r.ok) return r.status === 404 ? c.json(r.body, 404) : c.json(r.body, 409);
    return c.json({ transaction: r.transaction }, 200);
  }
);

app.openapi(
  createRoute({
    method: "post",
    path: "/admin/transactions/{id}/reject",
    operationId: "rejectBlinkCashTransactionAdmin",
    tags: TAG,
    security: bearer,
    middleware: [staff] as const,
    request: { params: TransactionIdParam, body: { ...json(ReasonBody), required: true } },
    responses,
  }),
  async (c) => {
    const { id } = c.req.valid("param");
    const { reason } = c.req.valid("json");
    const r = await rejectTxn(c.get("user").id, id, reason);
    if (!r.ok) return r.status === 404 ? c.json(r.body, 404) : c.json(r.body, 409);
    return c.json({ transaction: r.transaction }, 200);
  }
);

// ─── Reverse a completed transaction ─────────────────────────────────
app.openapi(
  createRoute({
    method: "post",
    path: "/admin/transactions/{id}/reverse",
    operationId: "reverseBlinkCashTransactionAdmin",
    tags: TAG,
    security: bearer,
    middleware: [staff] as const,
    request: { params: TransactionIdParam, body: { ...json(ReasonBody), required: true } },
    responses,
  }),
  async (c) => {
    const { id } = c.req.valid("param");
    const { reason } = c.req.valid("json");
    const r = await reverseTxn(c.get("user").id, id, reason);
    if (!r.ok) return r.status === 404 ? c.json(r.body, 404) : c.json(r.body, 409);
    return c.json({ transaction: r.transaction }, 200);
  }
);

export default app;
