import { env } from "../../config/env";
import { createHandoffCode, handoffUrl, posNotConfiguredBody } from "../../lib/pos-auth";
import { bearer, createRoute, ErrorSchema, errorResponses, json, router, z } from "../../openapi";
import { ownedStore } from "./shared";

const app = router();

const handoffBody = z.object({ store_id: z.string().uuid() }).openapi("MerchantPosHandoffBody");
const handoffResponse = z
  .object({
    code: z.string().describe("Single-use, valid 60 s"),
    url: z.string().describe("`${POS_PUBLIC_URL}/auth/handoff?code=…` — open it in the browser"),
  })
  .openapi("MerchantPosHandoff");

// ─── Merchant: open Blink POS already signed in ──────────────────────
// "Blink POS" in My Store calls this and opens the url; the POS exchanges the
// code at POST /pos/auth/handoff for its own tokens (src/lib/pos-auth.ts).
const route = createRoute({
  method: "post",
  path: "/pos/handoff",
  operationId: "createMerchantPosHandoff",
  tags: ["merchant"],
  security: bearer,
  request: { body: { ...json(handoffBody), required: true } },
  responses: {
    200: json(handoffResponse),
    400: errorResponses[400],
    401: errorResponses[401],
    403: json(ErrorSchema, "store_not_active"),
    404: errorResponses[404],
    503: json(ErrorSchema, "pos_not_configured"),
  },
});

app.openapi(route, async (c) => {
  if (!env.POS_JWT_SECRET || !env.POS_PUBLIC_URL) return c.json(posNotConfiguredBody, 503);
  const user = c.get("user");
  const { store_id } = c.req.valid("json");
  const store = await ownedStore(user.id, store_id);
  if (!store) return c.json({ error: "Store not found" }, 404);
  if (store.status !== "active") return c.json({ error: "This store is not active yet", code: "store_not_active" }, 403);
  const code = await createHandoffCode(user.id, store.id);
  return c.json({ code, url: handoffUrl(env.POS_PUBLIC_URL, code) }, 200);
});

export default app;
