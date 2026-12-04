import { uploadMerchantFile } from "../../lib/merchant-upload";
import { bearer, createRoute, ErrorSchema, errorResponses, json, router } from "../../openapi";
import { merchantUploadSchema, MerchantUploadResponse } from "../../validators/merchant";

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

  const res = await uploadMerchantFile(userId, body);
  return res.status === 200 ? c.json(res.body, 200) : c.json(res.body, res.status);
});

export default app;
