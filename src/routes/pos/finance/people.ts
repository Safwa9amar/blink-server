import { getPos, requirePosRole } from "../../../middleware/pos-auth";
import { bearer, createRoute, errorResponses, json, router } from "../../../openapi";
import { PosPeopleResponse } from "../../../validators/pos-finance";
import { loadPeople } from "./shared";

const app = router();

// ─── GET /pos/finance/people — everyone who put money in / took it out ──
app.openapi(
  createRoute({
    method: "get",
    path: "/people",
    operationId: "posListFinancePeople",
    tags: ["pos"],
    security: bearer,
    middleware: [requirePosRole("manager", "repair")] as const,
    responses: { 200: json(PosPeopleResponse), 401: errorResponses[401], 403: errorResponses[403] },
  }),
  async (c) => c.json({ people: await loadPeople(getPos(c).storeId) }, 200)
);

export default app;
