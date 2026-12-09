// POS "invoices" endpoints — mounted at /pos/invoices (routes/pos/index.ts). Legal sales invoices (facture).
// Created offline by the till (sync op invoice.create); this is the online read used by the lists.
import { INVOICE_COLUMNS, tillInvoiceRow } from "../../../lib/pos-sync-invoices";
import { supabaseAdmin } from "../../../lib/supabase";
import { getPos, requirePosRole } from "../../../middleware/pos-auth";
import { bearer, createRoute, errorResponses, json, router } from "../../../openapi";
import { PosInvoiceListResponse, posListInvoicesSchema } from "../../../validators/pos-invoices";

const app = router();

const SELECT = `${INVOICE_COLUMNS}, pos_sales(receipt_no, sale_date, total_amount, discount, cancelled_at)`;
const num = (v: unknown) => (v == null ? null : Number(v));

/** The user's text as a PostgREST `ilike` pattern inside an `or=(...)` list: reserved characters are dropped. */
export const searchPattern = (q: string) => `*${q.replace(/[,()*%\\"':]/g, " ").trim()}*`;

app.openapi(
  createRoute({
    method: "get",
    path: "/",
    operationId: "posListInvoices",
    tags: ["pos"],
    security: bearer,
    middleware: [requirePosRole("manager", "cashier")] as const,
    request: { query: posListInvoicesSchema },
    responses: { 200: json(PosInvoiceListResponse), 400: errorResponses[400], 401: errorResponses[401], 403: errorResponses[403] },
  }),
  async (c) => {
    const { storeId } = getPos(c);
    const q = c.req.valid("query");
    const offset = q.cursor ? Number(q.cursor) : 0;
    let query: any = supabaseAdmin.from("pos_invoices").select(SELECT).eq("store_id", storeId);
    if (q.from) query = query.gte("issued_at", q.from);
    if (q.to) query = query.lt("issued_at", q.to);
    const term = q.q ? searchPattern(q.q) : "";
    if (term.length > 2) query = query.or(`number.ilike.${term},customer->>name.ilike.${term}`);
    // One extra row tells whether another page exists.
    const { data, error } = await query.order("issued_at", { ascending: false }).order("id").range(offset, offset + q.limit);
    if (error) return c.json({ error: error.message }, 400);
    const rows = (data ?? []) as any[];
    const page = rows.slice(0, q.limit);
    const invoices = page.map((r) => {
      const s = r.pos_sales as any;
      return {
        ...tillInvoiceRow(r),
        sale: s
          ? { receipt_no: (s.receipt_no ?? null) as string | null, sale_date: (s.sale_date ?? null) as string | null, total_amount: num(s.total_amount), discount: num(s.discount), cancelled_at: (s.cancelled_at ?? null) as string | null }
          : null,
      };
    });
    return c.json({ invoices, next_cursor: rows.length > q.limit ? String(offset + q.limit) : null } as any, 200);
  }
);

export default app;
