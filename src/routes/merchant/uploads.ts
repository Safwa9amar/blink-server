import { storeMerchantFile } from "../../lib/merchant-upload";
import { bearer, createRoute, ErrorSchema, errorResponses, json, router } from "../../openapi";
import { merchantUploadSchema, MerchantUploadResponse } from "../../validators/merchant";

const ALLOWED = new Set(["image/jpeg", "image/jpg", "image/png", "image/webp", "application/pdf"]);
const MAX_BYTES = 8 * 1024 * 1024; // 8MB decoded cap

const app = router();

// ─── Merchant: upload a store/product photo or a verification document ─
// Same service-role flow as /auth/avatar; returns the public URL to store on
// the store / product / documents row.
const route = createRoute({
  method: "post",
  path: "/uploads",
  operationId: "uploadMerchantFile",
  tags: ["merchant"],
  security: bearer,
  request: { body: { ...json(merchantUploadSchema), required: true } },
  responses: {
    200: json(MerchantUploadResponse),
    400: errorResponses[400],
    401: errorResponses[401],
    403: errorResponses[403],
    413: json(ErrorSchema, "File too large"),
  },
});

app.openapi(route, async (c) => {
  const userId = c.get("userId");
  const body = c.req.valid("json");

  if (!ALLOWED.has(body.content_type)) return c.json({ error: "Unsupported file type" }, 400);

  const bytes = Buffer.from(body.base64, "base64");
  if (bytes.length === 0) return c.json({ error: "Empty file" }, 400);
  if (bytes.length > MAX_BYTES) return c.json({ error: "File too large (max 8MB)" }, 413);

  const res = await storeMerchantFile(userId, body.kind === "document" ? "documents" : "images", bytes, body.content_type);
  if ("error" in res) return c.json({ error: res.error }, 400);
  return c.json({ url: res.url }, 200);
});

export default app;
