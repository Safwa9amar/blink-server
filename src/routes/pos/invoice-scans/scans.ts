// Scan CRUD: create (upload / camera), read, discard, save. Manager+ (cost prices change); store-scoped.
import { createScan, loadScanRow, buildScanPayload, removePages } from "../../../lib/invoice-scan/pipeline";
import { ScanError } from "../../../lib/invoice-scan/types";
import { supabaseAdmin } from "../../../lib/supabase";
import { requirePosRole } from "../../../middleware/pos-auth";
import { bearer, createRoute, errorResponses, IdParam, json, OkSchema, router } from "../../../openapi";
import {
  PosInvoiceScanError,
  PosInvoiceScanResponse,
  PosSaveInvoiceScanResponse,
  posCreateScanBody,
  posSaveScanBody,
} from "../../../validators/pos-invoice-scans";
import { saveScan } from "./save";
import { principal, scanErrorBody, storeScanThrottle } from "./shared";

const app = router();
const gate = { 401: errorResponses[401], 403: errorResponses[403] } as const;
const err = (d: string) => json(PosInvoiceScanError, d);

app.openapi(
  createRoute({
    method: "post",
    path: "/",
    operationId: "posCreateInvoiceScan",
    tags: ["pos"],
    security: bearer,
    middleware: [requirePosRole("manager")] as const,
    request: { body: { ...json(posCreateScanBody), required: true } },
    responses: {
      201: json(PosInvoiceScanResponse, "Pages stored and read (takes ~5-15 s)"),
      400: err("Not an image / too large / not an invoice"),
      429: err("Too many scans"),
      501: err("The configured AI model cannot read images (code: ai_unavailable)"),
      502: err("OCR / AI failed (code: ocr_failed | ai_failed; scan_id is the kept failed scan)"),
      ...gate,
    },
  }),
  async (c) => {
    const who = principal(c);
    const { pages, source } = c.req.valid("json");
    const wait = storeScanThrottle.hit(who.storeId);
    if (wait > 0) return c.json({ error: `Too many scans. Please wait ${wait}s and try again.`, code: "throttled" }, 429);
    try {
      return c.json({ scan: await createScan(who, pages, source) } as any, 201);
    } catch (e) {
      if (e instanceof ScanError) {
        if (e.status === 400 || e.status === 501) storeScanThrottle.release(who.storeId);
        return c.json(scanErrorBody(e), e.status as any);
      }
      throw e;
    }
  }
);

app.openapi(
  createRoute({
    method: "get",
    path: "/{id}",
    operationId: "posGetInvoiceScan",
    tags: ["pos"],
    security: bearer,
    middleware: [requirePosRole("manager")] as const,
    request: { params: IdParam },
    responses: { 200: json(PosInvoiceScanResponse), 404: errorResponses[404], ...gate },
  }),
  async (c) => {
    const row = await loadScanRow(principal(c).storeId, c.req.valid("param").id);
    if (!row) return c.json({ error: "Invoice scan not found.", code: "scan_not_found" }, 404);
    return c.json({ scan: await buildScanPayload(row) } as any, 200);
  }
);

app.openapi(
  createRoute({
    method: "post",
    path: "/{id}/discard",
    operationId: "posDiscardInvoiceScan",
    tags: ["pos"],
    security: bearer,
    middleware: [requirePosRole("manager")] as const,
    request: { params: IdParam },
    responses: { 200: json(OkSchema), 404: errorResponses[404], 409: err("Already saved"), ...gate },
  }),
  async (c) => {
    const { storeId } = principal(c);
    const row = await loadScanRow(storeId, c.req.valid("param").id);
    if (!row) return c.json({ error: "Invoice scan not found.", code: "scan_not_found" }, 404);
    if (row.status === "saved") return c.json({ error: "This invoice was already saved.", code: "scan_not_ready" }, 409);
    // The status guard keeps a concurrent save from losing its pages.
    const { data } = await supabaseAdmin
      .from("pos_invoice_scans")
      .update({ status: "discarded", page_paths: [], ocr: null })
      .eq("id", row.id)
      .eq("store_id", storeId)
      .neq("status", "saved")
      .select("id");
    if (!data?.length) return c.json({ error: "This invoice was already saved.", code: "scan_not_ready" }, 409);
    await removePages(row.page_paths ?? []);
    return c.json({ success: true }, 200);
  }
);

app.openapi(
  createRoute({
    method: "post",
    path: "/{id}/save",
    operationId: "posSaveInvoiceScan",
    tags: ["pos"],
    security: bearer,
    middleware: [requirePosRole("manager")] as const,
    request: { params: IdParam, body: { ...json(posSaveScanBody), required: true } },
    responses: {
      201: json(PosSaveInvoiceScanResponse, "Purchase booked: stock, cost prices, price history and supplier balance updated"),
      400: err("Invalid input"),
      404: err("Scan not found in this store"),
      409: err("code: duplicate_invoice (duplicate = the clashing purchase) | scan_not_ready"),
      ...gate,
    },
  }),
  async (c) => {
    const r = await saveScan(principal(c), c.req.valid("param").id, c.req.valid("json"));
    if ("fail" in r) return c.json(r.fail.body as any, r.fail.status);
    return c.json({ result: r.result } as any, 201);
  }
);

export default app;
