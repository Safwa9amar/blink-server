import { listPosStores } from "../../../lib/pos-auth";
import { getPos } from "../../../middleware/pos-auth";
import { bearer, createRoute, errorResponses, json, router } from "../../../openapi";
import { PosMeResponse } from "../../../validators/pos-auth";

const app = router();

// ─── GET /pos/me ─────────────────────────────────────────────────────
const route = createRoute({
  method: "get",
  path: "/me",
  operationId: "posMe",
  tags: ["pos"],
  security: bearer,
  responses: { 200: json(PosMeResponse), 401: errorResponses[401] },
});
app.openapi(route, async (c) => {
  const pos = getPos(c);
  const user = c.get("user");
  const stores = await listPosStores(user.id);
  const store = stores.find((s) => s.id === pos.storeId);
  return c.json(
    {
      user: {
        id: user.id,
        full_name: [user.first_name, user.last_name].filter(Boolean).join(" ").trim(),
        phone: user.phone_number ?? null,
        avatar: user.profile_picture ?? null,
      },
      store: { id: pos.storeId, name: store?.name ?? "", logo: store?.logo ?? null },
      stores,
      staff: pos.staff ? { id: pos.staff.id, name: pos.staff.name, role: pos.staff.role, title: pos.staff.title ?? null, permissions: pos.staff.permissions ?? null } : null,
    },
    200
  );
});

export default app;
