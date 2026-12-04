import { bearer, createRoute, errorResponses, json, router } from "../../openapi";
import { createMerchantStoreSchema, MerchantStoreResponse } from "../../validators/merchant";
import { insertMerchantStore } from "./shared";

const app = router();

// ─── Merchant: create a store (lands under review) ───────────────────
const route = createRoute({
  method: "post",
  path: "/stores",
  operationId: "createMerchantStore",
  tags: ["merchant"],
  security: bearer,
  request: { body: { ...json(createMerchantStoreSchema), required: true } },
  responses: {
    201: json(MerchantStoreResponse, "Created"),
    400: errorResponses[400],
    401: errorResponses[401],
    403: errorResponses[403],
  },
});

app.openapi(route, async (c) => {
  const user = c.get("user");
  const res = await insertMerchantStore(user.id, c.req.valid("json"));
  if ("error" in res) return c.json({ error: res.error }, 400);
  return c.json({ store: res.store }, 201);
});

export default app;
