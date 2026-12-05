// "Send from phone": the till mints a 10-minute single-use link (QR); the phone page (public, no bearer)
// uploads the photos with that token; the till polls the link until the scan is ready.
import { createHash, randomBytes } from "node:crypto";
import { env } from "../../../config/env";
import { assertAiAvailable } from "../../../lib/invoice-scan/extract";
import { createScan, parsePages } from "../../../lib/invoice-scan/pipeline";
import { ScanError } from "../../../lib/invoice-scan/types";
import { supabaseAdmin } from "../../../lib/supabase";
import { requirePosRole } from "../../../middleware/pos-auth";
import { bearer, createRoute, errorResponses, json, OkSchema, router } from "../../../openapi";
import {
  PosInvoiceScanError,
  PosPhoneScanInfoResponse,
  PosScanLinkResponse,
  PosScanLinkStatusResponse,
  posPhoneScanBody,
  posScanTokenParam,
} from "../../../validators/pos-invoice-scans";
import { linkThrottle, phoneThrottle, principal, scanErrorBody, storeScanThrottle } from "./shared";

const app = router();
const gate = { 401: errorResponses[401], 403: errorResponses[403] } as const;
const err = (d: string) => json(PosInvoiceScanError, d);
const LINK_TTL_MS = 10 * 60 * 1000;

export const hashToken = (token: string) => createHash("sha256").update(token).digest("hex");

app.openapi(
  createRoute({
    method: "post",
    path: "/links",
    operationId: "posCreateInvoiceScanLink",
    tags: ["pos"],
    security: bearer,
    middleware: [requirePosRole("manager")] as const,
    responses: { 201: json(PosScanLinkResponse, "url = POS_PUBLIC_URL/scan/<token>; valid 10 minutes, single use"), 429: err("Too many links"), ...gate },
  }),
  async (c) => {
    const who = principal(c);
    if (linkThrottle.hit(who.storeId) > 0) return c.json({ error: "Too many links. Try again later.", code: "throttled" }, 429);
    const token = randomBytes(32).toString("base64url");
    const expires = new Date(Date.now() + LINK_TTL_MS).toISOString();
    const { error } = await supabaseAdmin.from("pos_scan_links").insert({
      store_id: who.storeId,
      token_hash: hashToken(token),
      expires_at: expires,
      staff_id: who.staffId,
      actor_user_id: who.actorId,
    });
    if (error) throw new Error(error.message);
    return c.json({ token, url: `${env.POS_PUBLIC_URL}/scan/${token}`, expires_at: expires }, 201);
  }
);

app.openapi(
  createRoute({
    method: "get",
    path: "/links/{token}",
    operationId: "posGetInvoiceScanLink",
    tags: ["pos"],
    security: bearer,
    middleware: [requirePosRole("manager")] as const,
    request: { params: posScanTokenParam },
    responses: { 200: json(PosScanLinkStatusResponse), 404: errorResponses[404], ...gate },
  }),
  async (c) => {
    const { storeId } = principal(c);
    const { data: link } = await supabaseAdmin
      .from("pos_scan_links")
      .select("scan_id,expires_at,used_at")
      .eq("token_hash", hashToken(c.req.valid("param").token))
      .eq("store_id", storeId)
      .maybeSingle();
    if (!link) return c.json({ error: "Link not found.", code: "link_not_found" }, 404);
    if (link.scan_id) {
      const { data: scan } = await supabaseAdmin.from("pos_invoice_scans").select("status").eq("id", link.scan_id).eq("store_id", storeId).maybeSingle();
      return c.json({ status: scan?.status === "failed" ? "failed" : "ready", scan_id: link.scan_id } as const, 200);
    }
    return c.json({ status: new Date(link.expires_at).getTime() < Date.now() ? "expired" : "waiting", scan_id: null } as const, 200);
  }
);

// ─── Public (no bearer): the phone page ─────────────────────────────

async function linkByToken(token: string) {
  const { data } = await supabaseAdmin
    .from("pos_scan_links")
    .select("id,store_id,staff_id,actor_user_id,expires_at,used_at,store:stores(name)")
    .eq("token_hash", hashToken(token))
    .maybeSingle();
  return data as any | null;
}

app.openapi(
  createRoute({
    method: "get",
    path: "/phone/{token}",
    operationId: "posGetInvoiceScanPhoneLink",
    tags: ["pos"],
    request: { params: posScanTokenParam },
    responses: { 200: json(PosPhoneScanInfoResponse, "Public: is this link still usable?"), 429: err("Too many requests") },
  }),
  async (c) => {
    if (phoneThrottle.hit(hashToken(c.req.valid("param").token)) > 0) return c.json({ error: "Too many requests.", code: "throttled" }, 429);
    const link = await linkByToken(c.req.valid("param").token);
    const valid = !!link && !link.used_at && new Date(link.expires_at).getTime() > Date.now();
    if (!valid) return c.json({ valid: false, store_name: null, expires_at: null }, 200);
    const store = Array.isArray(link.store) ? link.store[0] : link.store;
    return c.json({ valid: true, store_name: store?.name ?? null, expires_at: link.expires_at }, 200);
  }
);

app.openapi(
  createRoute({
    method: "post",
    path: "/phone/{token}",
    operationId: "posUploadInvoiceScanFromPhone",
    tags: ["pos"],
    request: { params: posScanTokenParam, body: { ...json(posPhoneScanBody), required: true } },
    responses: {
      201: json(OkSchema, "Pages received; the till picks the scan up by polling the link"),
      400: err("Not an image / too large"),
      410: err("code: link_expired (unknown, expired or already used)"),
      429: err("Too many requests"),
      501: err("The configured AI model cannot read images"),
      502: err("OCR / AI failed"),
    },
  }),
  async (c) => {
    if (phoneThrottle.hit(hashToken(c.req.valid("param").token)) > 0) return c.json({ error: "Too many requests.", code: "throttled" }, 429);
    const { token } = c.req.valid("param");
    const { pages } = c.req.valid("json");
    const gone = () => c.json({ error: "This link has expired. Scan a new QR code.", code: "link_expired" }, 410);
    try {
      // Reject bad photos and an unusable AI before the single-use link is spent.
      parsePages(pages);
      const link = await linkByToken(token);
      if (!link || link.used_at || new Date(link.expires_at).getTime() <= Date.now()) return gone();
      await assertAiAvailable();
      if (storeScanThrottle.hit(link.store_id) > 0) return c.json({ error: "Too many scans. Try again in a while.", code: "throttled" }, 429);

      // Claim the link atomically: of two concurrent uploads only one wins.
      const { data: claimed } = await supabaseAdmin
        .from("pos_scan_links")
        .update({ used_at: new Date().toISOString() })
        .eq("id", link.id)
        .is("used_at", null)
        .gt("expires_at", new Date().toISOString())
        .select("id");
      if (!claimed?.length) {
        storeScanThrottle.release(link.store_id);
        return gone();
      }
      const who = { storeId: link.store_id as string, staffId: (link.staff_id ?? null) as string | null, actorId: (link.actor_user_id ?? null) as string | null };
      try {
        const scan = await createScan(who, pages, "phone");
        await supabaseAdmin.from("pos_scan_links").update({ scan_id: scan.id }).eq("id", link.id);
      } catch (e) {
        // A failed reading must not spend the link: give it back so the phone can send again
        // (until it expires). The till keeps polling "waiting".
        await supabaseAdmin.from("pos_scan_links").update({ used_at: null, scan_id: null }).eq("id", link.id);
        throw e;
      }
      return c.json({ success: true }, 201);
    } catch (e) {
      if (e instanceof ScanError) return c.json(scanErrorBody(e), e.status as any);
      throw e;
    }
  }
);

export default app;
