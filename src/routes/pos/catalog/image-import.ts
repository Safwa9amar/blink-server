// POST /pos/catalog/image-from-url — downloads a product photo from a URL (SSRF-guarded,
// see lib/image-import.ts + lib/image-fetch.ts) and stores it in Blink's `merchant` bucket.
import { downloadImage } from "../../../lib/image-fetch";
import { IMPORT_STATUS, ImageImportError } from "../../../lib/image-import";
import { storeMerchantFile } from "../../../lib/merchant-upload";
import { requirePosRole } from "../../../middleware/pos-auth";
import { bearer, createRoute, errorResponses, json, router } from "../../../openapi";
import { PosCatalogError, PosImageFromUrlResponse, posImageFromUrlSchema } from "../../../validators/pos-catalog";

const app = router();

app.openapi(
  createRoute({
    method: "post",
    path: "/image-from-url",
    operationId: "posImportImageFromUrl",
    tags: ["pos"],
    security: bearer,
    middleware: [requirePosRole("manager")] as const,
    request: { body: { ...json(posImageFromUrlSchema), required: true } },
    responses: {
      200: json(PosImageFromUrlResponse),
      400: json(PosCatalogError, "invalid_url | blocked_host | too_large | not_image | fetch_failed | timeout"),
      401: errorResponses[401],
      403: errorResponses[403],
    },
  }),
  async (c) => {
    const { url } = c.req.valid("json");
    try {
      const img = await downloadImage(url);
      const stored = await storeMerchantFile(c.get("userId"), "images", img.bytes, img.contentType);
      if ("error" in stored) return c.json({ error: stored.error, code: "fetch_failed" }, 400);
      return c.json({ url: stored.url }, 200);
    } catch (e) {
      if (e instanceof ImageImportError) return c.json({ error: e.message === e.code ? IMPORT_STATUS[e.code] : e.message, code: e.code }, 400);
      throw e;
    }
  }
);

export default app;
