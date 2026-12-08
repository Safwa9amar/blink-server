// GET /pos/search/peek — the key fields of one record for the palette's side panel.
import { canSeeCosts, effective, type PermStaff } from "../../../lib/pos-permissions";
import { hrefs, kindAllowedFor, KIND_ROLES, orderRef, poRef, stockStatus, type SearchAction, type SearchKind } from "../../../lib/pos-search";
import { orderStatusCode } from "../../../lib/pos-search";
import { supabaseAdmin } from "../../../lib/supabase";
import { getPos, requirePosRole } from "../../../middleware/pos-auth";
import { bearer, createRoute, errorResponses, json, router } from "../../../openapi";
import { PosPeekResponse, posPeekQuery } from "../../../validators/pos-search";
import { roleOf, staffOf } from "./shared";

const app = router();
const db = supabaseAdmin;

type FieldType = "text" | "money" | "date" | "status" | "phone" | "qty";
interface Field {
  label_key: string;
  value: string | number;
  type: FieldType;
}
interface Peek {
  title: string;
  image?: string;
  fields: Field[];
  href: string;
  actions: SearchAction[];
}

/** Fields with an empty value are dropped. */
const f = (key: string, value: unknown, type: FieldType = "text"): Field[] => {
  if (value === null || value === undefined || value === "") return [];
  const v = type === "money" || type === "qty" ? Number(value) : String(value);
  if (typeof v === "number" && !Number.isFinite(v)) return [];
  return [{ label_key: `search.fields.${key}`, value: v, type }];
};
const day = (v: unknown) => (v ? String(v).slice(0, 10) : null);
const lines = (rows: Array<{ name: string; quantity: number }>, max = 6) => {
  const shown = rows.slice(0, max).map((r) => `${r.name} ×${r.quantity}`);
  if (rows.length > max) shown.push(`+${rows.length - max}`);
  return shown.join(", ");
};

type Loader = (storeId: string, id: string, ctx: { role: ReturnType<typeof roleOf>; staffId: string | null; staff: PermStaff | null }) => Promise<Peek | null>;

const LOADERS: Record<SearchKind, Loader> = {
  async product(storeId, id, { staff }) {
    const { data: p } = await db.from("store_products").select("id,title,brand,barcode,category,price,pos_price,cost_price,stock,min_stock,sale_unit,expiry_date,image").eq("id", id).eq("store_id", storeId).maybeSingle();
    if (!p) return null;
    const { data: codes } = await db.from("pos_barcodes").select("code").eq("store_id", storeId).eq("product_id", id).limit(10);
    const barcodes = [p.barcode, ...((codes ?? []) as any[]).map((c) => c.code)].filter(Boolean).join(", ");
    const sell = p.pos_price ?? p.price;
    const cost = canSeeCosts(staff) && p.cost_price != null ? Number(p.cost_price) : null;
    return {
      title: p.title,
      image: p.image || undefined,
      fields: [
        ...f("barcode", barcodes),
        ...f("brand", p.brand),
        ...f("category", p.category),
        ...f("price", sell, "money"),
        ...f("cost", cost, "money"),
        ...f("margin", cost != null ? Number(sell) - cost : null, "money"),
        ...f("stock", p.stock, "qty"),
        ...f("min_stock", Number(p.min_stock) > 0 ? p.min_stock : null, "qty"),
        ...f("unit", p.sale_unit && p.sale_unit !== "each" ? p.sale_unit : null),
        ...f("expiry", day(p.expiry_date), "date"),
        ...f("status", stockStatus(Number(p.stock ?? 0), Number(p.min_stock ?? 0)), "status"),
      ],
      href: hrefs.product(id),
      actions: ["add_to_till"],
    };
  },

  async pack(storeId, id) {
    const { data: p } = await db.from("store_packs").select("id,name,description,image,status,items,discount_enabled,discount_percent").eq("id", id).eq("store_id", storeId).maybeSingle();
    if (!p) return null;
    const items = (Array.isArray(p.items) ? p.items : []) as Array<{ product_id: string; quantity: number }>;
    const ids = [...new Set(items.map((i) => i.product_id))];
    const names = new Map<string, string>();
    if (ids.length) {
      const { data } = await db.from("store_products").select("id,title").in("id", ids);
      for (const r of (data ?? []) as any[]) names.set(r.id, r.title);
    }
    return {
      title: p.name,
      image: p.image || undefined,
      fields: [
        ...f("status", p.status, "status"),
        ...f("items_count", items.length, "qty"),
        ...f("contents", lines(items.map((i) => ({ name: names.get(i.product_id) ?? "?", quantity: i.quantity })))),
        ...f("discount", p.discount_enabled && p.discount_percent > 0 ? `${p.discount_percent}%` : null),
        ...f("description", p.description),
      ],
      href: hrefs.pack(id),
      actions: p.status === "active" ? ["add_to_till"] : [],
    };
  },

  async customer(storeId, id) {
    const { data: c } = await db.from("pos_customers").select("id,name,phone,email,address,balance,credit_limit,last_reminded_at,created_at").eq("id", id).eq("store_id", storeId).maybeSingle();
    if (!c) return null;
    return {
      title: c.name,
      fields: [
        ...f("phone", c.phone, "phone"),
        ...f("email", c.email),
        ...f("address", c.address),
        ...f("balance", c.balance, "money"),
        ...f("credit_limit", c.credit_limit, "money"),
        ...f("last_reminded", day(c.last_reminded_at), "date"),
        ...f("since", day(c.created_at), "date"),
      ],
      href: hrefs.customer(id),
      actions: ["record_payment"],
    };
  },

  async sale(storeId, id, { staff, staffId }) {
    let q = db.from("pos_sales").select("id,receipt_no,total_amount,discount,amount_paid,payment_type,sale_date,due_date,customer_id,staff_id,cancelled_at,cancel_reason").eq("id", id).eq("store_id", storeId);
    if (staff && !effective(staff, "sales_history") && staffId) q = q.eq("staff_id", staffId);
    const { data: s } = await q.maybeSingle();
    if (!s) return null;
    const [{ data: items }, { data: cust }] = await Promise.all([
      db.from("pos_sale_items").select("product_title,quantity").eq("sale_id", id).eq("store_id", storeId).limit(50),
      s.customer_id ? db.from("pos_customers").select("name").eq("id", s.customer_id).eq("store_id", storeId).maybeSingle() : Promise.resolve({ data: null as any }),
    ]);
    const total = Number(s.total_amount);
    return {
      title: `#${s.receipt_no}`,
      fields: [
        ...f("date", s.sale_date, "date"),
        ...f("customer", cust?.name),
        ...f("payment", s.payment_type, "status"),
        ...f("cancelled", s.cancelled_at ? "cancelled" : null, "status"),
        ...f("total", total, "money"),
        ...f("discount", Number(s.discount) > 0 ? s.discount : null, "money"),
        ...f("paid", s.amount_paid, "money"),
        ...f("due_date", day(s.due_date), "date"),
        ...f("items", lines(((items ?? []) as any[]).map((i) => ({ name: i.product_title, quantity: Number(i.quantity) })))),
      ],
      href: hrefs.sale(id),
      actions: ["reprint"],
    };
  },

  async order(storeId, id) {
    const { data: o } = await db.from("orders").select("id,status,merchant_status,total,delivery_fee,items,created_at,customer_id").eq("id", id).eq("store_id", storeId).maybeSingle();
    if (!o) return null;
    const { data: u } = await db.from("users").select("first_name,last_name,phone_number").eq("id", o.customer_id).maybeSingle();
    const items = ((o.items ?? []) as Array<{ name: string; quantity: number }>).map((i) => ({ name: i.name, quantity: i.quantity }));
    return {
      title: orderRef(o.id),
      fields: [
        ...f("status", orderStatusCode(o as any), "status"),
        ...f("customer", [u?.first_name, u?.last_name].filter(Boolean).join(" ")),
        ...f("phone", u?.phone_number, "phone"),
        ...f("date", o.created_at, "date"),
        ...f("items", lines(items)),
        ...f("delivery_fee", Number(o.delivery_fee) > 0 ? o.delivery_fee : null, "money"),
        ...f("total", o.total, "money"),
      ],
      href: hrefs.order(id),
      actions: [],
    };
  },

  async repair(storeId, id) {
    const { data: r } = await db.from("pos_repair_jobs").select("id,ticket_number,customer_name,customer_phone,device_model,imei,reported_problem,status,estimated_cost,final_cost,paid_amount,created_at,ready_at").eq("id", id).eq("store_id", storeId).maybeSingle();
    if (!r) return null;
    return {
      title: r.device_model || `#${r.ticket_number}`,
      fields: [
        ...f("ticket", `#${r.ticket_number}`),
        ...f("status", r.status, "status"),
        ...f("customer", r.customer_name),
        ...f("phone", r.customer_phone, "phone"),
        ...f("imei", r.imei),
        ...f("problem", r.reported_problem),
        ...f("estimate", r.estimated_cost, "money"),
        ...f("final_cost", r.final_cost, "money"),
        ...f("paid", Number(r.paid_amount) > 0 ? r.paid_amount : null, "money"),
        ...f("received", day(r.created_at), "date"),
        ...f("ready_at", day(r.ready_at), "date"),
      ],
      href: hrefs.repair(id),
      actions: [],
    };
  },

  async supplier(storeId, id) {
    const { data: s } = await db.from("pos_suppliers").select("id,name,contact_name,phone,email,address,balance,category,payment_terms,status,logo_url").eq("id", id).eq("store_id", storeId).maybeSingle();
    if (!s) return null;
    return {
      title: s.name,
      image: s.logo_url || undefined,
      fields: [
        ...f("status", s.status, "status"),
        ...f("contact", s.contact_name),
        ...f("phone", s.phone, "phone"),
        ...f("email", s.email),
        ...f("address", s.address),
        ...f("category", s.category),
        ...f("payment_terms", s.payment_terms),
        ...f("balance", s.balance, "money"),
      ],
      href: hrefs.supplier(id),
      actions: [],
    };
  },

  async purchase_order(storeId, id) {
    const { data: p } = await db.from("pos_purchase_orders").select("id,supplier_id,status,total_cost,order_date,expected_delivery_date,notes").eq("id", id).eq("store_id", storeId).maybeSingle();
    if (!p) return null;
    const [{ data: sup }, { data: items }] = await Promise.all([
      db.from("pos_suppliers").select("name").eq("id", p.supplier_id).eq("store_id", storeId).maybeSingle(),
      db.from("pos_purchase_order_items").select("product_title,quantity").eq("purchase_order_id", id).eq("store_id", storeId).limit(50),
    ]);
    return {
      title: sup?.name || `#${poRef(id)}`,
      fields: [
        ...f("reference", `#${poRef(id)}`),
        ...f("status", p.status, "status"),
        ...f("order_date", day(p.order_date), "date"),
        ...f("expected_date", day(p.expected_delivery_date), "date"),
        ...f("items", lines(((items ?? []) as any[]).map((i) => ({ name: i.product_title, quantity: Number(i.quantity) })))),
        ...f("total", p.total_cost, "money"),
        ...f("notes", p.notes),
      ],
      href: hrefs.purchaseOrder(p.supplier_id, id),
      actions: [],
    };
  },

  async expense(storeId, id) {
    const { data: e } = await db.from("pos_expenses").select("id,description,amount,expense_date,person_name,category:pos_expense_categories(name)").eq("id", id).eq("store_id", storeId).maybeSingle();
    if (!e) return null;
    return {
      title: e.description,
      fields: [
        ...f("amount", e.amount, "money"),
        ...f("category", (e as any).category?.name),
        ...f("person", e.person_name),
        ...f("date", day(e.expense_date), "date"),
      ],
      href: hrefs.expense(id),
      actions: [],
    };
  },
};

const route = createRoute({
  method: "get",
  path: "/peek",
  operationId: "posSearchPeek",
  tags: ["pos"],
  summary: "Key fields of one search result (the palette's peek panel)",
  security: bearer,
  middleware: [requirePosRole("manager", "cashier", "repair")] as const,
  request: { query: posPeekQuery },
  responses: { 200: json(PosPeekResponse), 401: errorResponses[401], 403: errorResponses[403], 404: errorResponses[404] },
});

app.openapi(route, async (c) => {
  const { storeId, staff } = getPos(c);
  const { kind, id } = c.req.valid("query");
  const role = roleOf(c);
  if (!kindAllowedFor(staffOf(c), kind)) return c.json({ error: `Access denied. Required: owner or ${KIND_ROLES[kind].filter((r) => r !== "owner").join(" | ")}`, code: "pos_role_denied" }, 403);
  const peek = await LOADERS[kind](storeId, id, { role, staffId: staff?.id ?? null, staff: staffOf(c) });
  if (!peek) return c.json({ error: "Not found", code: "not_found" }, 404);
  return c.json({ kind, id, ...peek }, 200);
});

export default app;
