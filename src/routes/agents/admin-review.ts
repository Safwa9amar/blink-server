// Staff review of agent shops and business documents. Tagged admin-* so it
// stays out of the mobile client (orval skips it); the dashboard calls it.
import { z } from "@hono/zod-openapi";
import { reviewAgentDocument, reviewAgentShop } from "../../lib/agent-review";
import { requireStaff } from "../../middleware/auth";
import { bearer, createRoute, errorResponses, IdParam, json, router } from "../../openapi";
import { AgentProfileSchema, AgentShopSchema } from "../../validators/auth";
import { reviewAgentDocumentSchema, reviewAgentShopSchema } from "../../validators/agents";

const app = router();

// ─── Staff: approve / reject an agent shop ───────────────────────────
app.openapi(
  createRoute({
    method: "patch",
    path: "/admin/shops/{id}/review",
    operationId: "reviewAgentShop",
    tags: ["admin-agents"],
    security: bearer,
    middleware: [requireStaff()] as const,
    request: { params: IdParam, body: { ...json(reviewAgentShopSchema), required: true } },
    responses: {
      200: json(z.object({ shop: AgentShopSchema })),
      401: errorResponses[401],
      403: errorResponses[403],
      404: errorResponses[404],
    },
  }),
  async (c) => {
    const { id } = c.req.valid("param");
    const { review_status } = c.req.valid("json");
    const data = await reviewAgentShop(id, review_status);
    if (!data) return c.json({ error: "Shop not found" }, 404);
    return c.json({ shop: { ...data, documents: data.documents ?? {} } }, 200);
  }
);

// ─── Staff: verify / reject an agent's commercial register scan ──────
app.openapi(
  createRoute({
    method: "patch",
    path: "/admin/agents/{id}/documents",
    operationId: "reviewAgentDocument",
    tags: ["admin-agents"],
    security: bearer,
    middleware: [requireStaff()] as const,
    request: { params: IdParam, body: { ...json(reviewAgentDocumentSchema), required: true } },
    responses: {
      200: json(z.object({ profile: AgentProfileSchema })),
      400: errorResponses[400],
      401: errorResponses[401],
      403: errorResponses[403],
      404: errorResponses[404],
    },
  }),
  async (c) => {
    const { id: userId } = c.req.valid("param");
    const { document, status, reason } = c.req.valid("json");
    const res = await reviewAgentDocument(userId, document, status, reason);
    if (!res.ok) {
      if (res.error === "not_found") return c.json({ error: "Agent not found" }, 404);
      if (res.error === "not_uploaded") return c.json({ error: "Document not uploaded" }, 400);
      return c.json({ error: res.message ?? "Update failed" }, 400);
    }
    return c.json({ profile: { ...res.profile, documents: res.profile.documents ?? {} } }, 200);
  }
);

export default app;
