// POS part purchases: parts bought from other shops on a receipt (the shop is a pos_suppliers row),
// with an optional receipt photo (pos_receipt_images) and an AI scan that pre-fills the form.
// Ported from safwanPos src/app/repairs/purchases/actions.ts + src/ai/flows/receipt-scan-flow.ts.
import { buildProvider, getAiConfig } from "../../../lib/ai-settings";
import { parseImageDataUrl } from "../../../lib/pos-repairs";
import { supabaseAdmin } from "../../../lib/supabase";
import { requirePosRole } from "../../../middleware/pos-auth";
import { bearer, createRoute, ErrorSchema, errorResponses, IdParam, json, OkSchema, router, z } from "../../../openapi";
import {
  PartPurchaseCreatedResponse,
  PartPurchaseListResponse,
  ReceiptImageResponse,
  ReceiptScanResponse,
  assignItemSchema,
  partPurchaseSchema,
  scanReceiptSchema,
} from "../../../validators/pos-repairs";
import { RepairError, actorNames, fetchAll, must, parseDateInput, rpc, who } from "./shared";

const app = router();
const ItemIdParam = z.object({ itemId: z.string().openapi({ param: { name: "itemId", in: "path" } }) });
const gateErrors = { 401: errorResponses[401], 403: errorResponses[403] } as const;

// ─── GET /pos/repairs/purchases ──────────────────────────────────────
app.openapi(
  createRoute({
    method: "get",
    path: "/purchases",
    operationId: "posListPartPurchases",
    tags: ["pos"],
    security: bearer,
    middleware: [requirePosRole("manager", "repair")] as const,
    responses: { 200: json(PartPurchaseListResponse), ...gateErrors },
  }),
  async (c) => {
    const { storeId } = who(c);
    const [purchases, stores, openJobs] = await Promise.all([
      fetchAll((from, to) =>
        supabaseAdmin
          .from("pos_part_purchases")
          .select(
            `*, supplier:pos_suppliers(id, name, balance),
             items:pos_part_purchase_items(*, repair_part:pos_repair_parts(id, unit_price, job:pos_repair_jobs(id, ticket_number, device_model))),
             image:pos_receipt_images(id)`
          )
          .eq("store_id", storeId)
          .order("purchase_date", { ascending: false })
          .order("id")
          .range(from, to)
      ),
      fetchAll((from, to) =>
        supabaseAdmin.from("pos_suppliers").select("id, name, phone, balance").eq("store_id", storeId).order("name").order("id").range(from, to)
      ),
      fetchAll((from, to) =>
        supabaseAdmin
          .from("pos_repair_jobs")
          .select("id, ticket_number, device_model, customer_name")
          .eq("store_id", storeId)
          .not("status", "in", "(COLLECTED,CANCELLED)")
          .order("ticket_number", { ascending: false })
          .range(from, to)
      ),
    ]);
    const one = <T>(v: T | T[] | null): T | null => (Array.isArray(v) ? (v[0] ?? null) : v);
    const nameOf = await actorNames(purchases.map((p: any) => ({ staff: p.staff_id, actor: p.actor_user_id })));
    return c.json(
      {
        purchases: purchases.map(({ image, items, ...p }: any) => ({
          ...p,
          items: (items ?? []).map(({ repair_part, ...i }: any) => ({ ...i, repair_part: one(repair_part) })),
          has_image: !!one(image),
          created_by_name: nameOf({ staff: p.staff_id, actor: p.actor_user_id }),
        })),
        stores,
        open_jobs: openJobs,
      } as any,
      200
    );
  }
);

// ─── POST /pos/repairs/purchases ─────────────────────────────────────
app.openapi(
  createRoute({
    method: "post",
    path: "/purchases",
    operationId: "posCreatePartPurchase",
    tags: ["pos"],
    security: bearer,
    middleware: [requirePosRole("manager", "repair")] as const,
    request: { body: { ...json(partPurchaseSchema), required: true } },
    responses: { 201: json(PartPurchaseCreatedResponse), 400: errorResponses[400], ...gateErrors, 404: errorResponses[404] },
  }),
  async (c) => {
    const { storeId, staffId, actorId } = who(c);
    const { image: imageUrl, purchase_date, ...data } = c.req.valid("json");
    let purchaseDate: string | null = null;
    if (purchase_date) {
      const d = parseDateInput(purchase_date);
      if (!d) return c.json({ error: "The purchase date is not a valid date." }, 400);
      purchaseDate = d.toISOString();
    }
    const image = imageUrl ? parseImageDataUrl(imageUrl) : null;
    if (imageUrl && !image) return c.json({ error: "The receipt photo is not a supported image, or it is too large." }, 400);

    const out = await rpc<{ purchase_id: string; supplier_id: string }>("pos_part_purchase_create", {
      p_store: storeId,
      p_staff: staffId,
      p_actor: actorId,
      p: { ...data, purchase_date: purchaseDate, image_mime: image?.mimeType ?? null, image_base64: image?.base64 ?? null },
    });
    return c.json({ purchase_id: out.purchase_id, supplier_id: out.supplier_id }, 201);
  }
);

// ─── POST /pos/repairs/purchases/items/{itemId}/assign ───────────────
// Fits a receipt item that was bought without a job to an open job.
app.openapi(
  createRoute({
    method: "post",
    path: "/purchases/items/{itemId}/assign",
    operationId: "posAssignPartPurchaseItem",
    tags: ["pos"],
    security: bearer,
    middleware: [requirePosRole("manager", "repair")] as const,
    request: { params: ItemIdParam, body: { ...json(assignItemSchema), required: true } },
    responses: { 200: json(OkSchema), 400: errorResponses[400], ...gateErrors, 404: errorResponses[404] },
  }),
  async (c) => {
    const { storeId } = who(c);
    const { itemId } = c.req.valid("param");
    const { job_id, unit_price } = c.req.valid("json");
    await rpc("pos_part_purchase_assign_item", { p_store: storeId, p_item: itemId, p_job: job_id, p_unit_price: unit_price });
    return c.json({ success: true }, 200);
  }
);

// ─── DELETE /pos/repairs/purchases/{id} ──────────────────────────────
// A purchase entered by mistake: its unpaid amount comes off the store's balance and its parts come off
// open jobs. Refused once a part from it was charged on a collected job (that bill is final).
app.openapi(
  createRoute({
    method: "delete",
    path: "/purchases/{id}",
    operationId: "posDeletePartPurchase",
    tags: ["pos"],
    security: bearer,
    middleware: [requirePosRole("manager", "repair")] as const,
    request: { params: IdParam },
    responses: { 200: json(OkSchema), 400: errorResponses[400], ...gateErrors, 404: errorResponses[404] },
  }),
  async (c) => {
    const { storeId } = who(c);
    await rpc("pos_part_purchase_delete", { p_store: storeId, p_purchase: c.req.valid("param").id });
    return c.json({ success: true }, 200);
  }
);

// ─── GET /pos/repairs/purchases/{id}/receipt-image ───────────────────
app.openapi(
  createRoute({
    method: "get",
    path: "/purchases/{id}/receipt-image",
    operationId: "posGetReceiptImage",
    tags: ["pos"],
    security: bearer,
    middleware: [requirePosRole("manager", "repair")] as const,
    request: { params: IdParam },
    responses: { 200: json(ReceiptImageResponse), ...gateErrors, 404: errorResponses[404] },
  }),
  async (c) => {
    const { storeId } = who(c);
    const img = must(
      await supabaseAdmin
        .from("pos_receipt_images")
        .select("mime_type, data")
        .eq("purchase_id", c.req.valid("param").id)
        .eq("store_id", storeId)
        .maybeSingle()
    ) as { mime_type: string; data: string } | null;
    if (!img) return c.json({ error: "No photo was saved for this receipt." }, 404);
    return c.json({ data_url: `data:${img.mime_type};base64,${img.data}` }, 200);
  }
);

// ─── POST /pos/repairs/purchases/scan ────────────────────────────────
// Reads a photo of a receipt and returns what is on it. Nothing is saved: the result is a
// suggestion the user reviews before creating the purchase. Uses Blink's configured AI provider
// (ai_settings / ai_provider_configs) — 501 `ai_unavailable` when it cannot read images.
const ScanSchema = z.object({
  is_receipt: z.boolean().catch(false),
  store_name: z.string().nullable().catch(null),
  store_phone: z.string().nullable().catch(null),
  receipt_number: z.string().nullable().catch(null),
  date: z.string().nullable().catch(null),
  items: z
    .array(z.object({ description: z.string(), quantity: z.number().catch(1), unit_price: z.number().catch(0) }))
    .catch([]),
  total: z.number().nullable().catch(null),
  amount_paid: z.number().nullable().catch(null),
});

const SCAN_PROMPT = `You are reading a photo of a receipt from a phone parts / electronics store.
Receipts may be printed or handwritten, in French, Arabic or English, with amounts in Algerian dinars (DA / DZD).
Extract the store, the receipt number, the date, every line item and the total.
- Amounts are plain numbers without currency or thousands separators ("1 500,00 DA" is 1500).
- Dates are day-first (18/09/2026 is 2026-09-18).
- If a quantity is missing use 1. If only a line total is shown, divide it by the quantity for unit_price.
- Do not invent values: use null for anything you cannot read.
- If the image is not a receipt, set is_receipt to false and leave the rest empty.
Answer with ONE JSON object and nothing else, exactly this shape:
{"is_receipt": boolean, "store_name": string|null, "store_phone": string|null, "receipt_number": string|null,
 "date": "YYYY-MM-DD"|null, "items": [{"description": string, "quantity": number, "unit_price": number}],
 "total": number|null, "amount_paid": number|null}
("amount_paid" is the amount marked as paid - versement / payé / مدفوع - or null if not shown.)`;

/** 60 scans per user per hour (the AI call is the costly part). */
const SCAN_LIMIT = 60;
const SCAN_WINDOW_MS = 60 * 60 * 1000;
const scanHits = new Map<string, number[]>();
function scanThrottle(userId: string): number {
  const now = Date.now();
  const hits = (scanHits.get(userId) ?? []).filter((t) => now - t < SCAN_WINDOW_MS);
  if (hits.length >= SCAN_LIMIT) {
    scanHits.set(userId, hits);
    return Math.ceil((hits[0] + SCAN_WINDOW_MS - now) / 1000);
  }
  hits.push(now);
  scanHits.set(userId, hits);
  return 0;
}

const unavailable = () => new RepairError("Receipt scanning is unavailable: the configured AI model cannot read images.", 501, "ai_unavailable");

function extractJson(text: string): unknown {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(text.slice(start, end + 1));
  } catch {
    return null;
  }
}

app.openapi(
  createRoute({
    method: "post",
    path: "/purchases/scan",
    operationId: "posScanPartReceipt",
    tags: ["pos"],
    security: bearer,
    middleware: [requirePosRole("manager", "repair")] as const,
    request: { body: { ...json(scanReceiptSchema), required: true } },
    responses: {
      200: json(ReceiptScanResponse),
      400: errorResponses[400],
      ...gateErrors,
      429: errorResponses[429],
      501: json(ErrorSchema, "The configured AI provider cannot read images"),
    },
  }),
  async (c) => {
    const { actorId } = who(c);
    const { image } = c.req.valid("json");
    if (!parseImageDataUrl(image)) return c.json({ error: "That file is not a supported image, or it is too large." }, 400);
    const wait = scanThrottle(actorId);
    if (wait > 0) return c.json({ error: `Too many scans. Please wait ${wait}s and try again.` }, 429);

    let client;
    let model: string | undefined;
    try {
      const cfg = await getAiConfig();
      const provider = buildProvider(cfg);
      if (!provider.getClient) throw unavailable();
      client = provider.getClient();
      // The admin's chat model may be text-only: OpenRouter defaults to a vision-capable model.
      model =
        process.env.POS_RECEIPT_SCAN_MODEL ||
        (cfg.provider === "openrouter" ? "google/gemini-2.5-flash" : (cfg.model ?? (await provider.resolveModel?.(undefined))));
    } catch (e) {
      if (e instanceof RepairError) throw e;
      throw unavailable();
    }
    if (!model) throw unavailable();

    let text = "";
    for (let attempt = 0; ; attempt++) {
      try {
        const res = await client.chat.completions.create(
          {
            model,
            temperature: 0,
            max_tokens: 2000,
            messages: [
              {
                role: "user",
                content: [
                  { type: "image_url", image_url: { url: image } },
                  { type: "text", text: SCAN_PROMPT },
                ],
              },
            ],
          },
          { timeout: 45_000, maxRetries: 0 }
        );
        text = res.choices[0]?.message?.content ?? "";
        break;
      } catch (e: any) {
        const status = Number(e?.status);
        // 429 / 503 "high demand" last a few seconds: retry once before giving up.
        if ((status === 429 || status === 503) && attempt < 1) {
          await new Promise((r) => setTimeout(r, 1500));
          continue;
        }
        console.error("[pos-repairs] receipt scan:", e?.message);
        if ([400, 401, 403, 404, 415, 422].includes(status)) throw unavailable();
        throw new RepairError("The receipt could not be read. Enter it by hand.", 502, "scan_failed");
      }
    }
    const parsed = ScanSchema.safeParse(extractJson(text));
    if (!parsed.success) return c.json({ error: "The receipt could not be read. Enter it by hand." }, 400);
    if (!parsed.data.is_receipt) return c.json({ error: "This does not look like a receipt." }, 400);
    return c.json({ scan: parsed.data }, 200);
  }
);

export default app;
