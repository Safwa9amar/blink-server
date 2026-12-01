import { LIBRARY_COLUMNS, matchLibrary, withLibraryRows } from "../../lib/library-match";
import { bearer, createRoute, errorResponses, json, router } from "../../openapi";
import { LibraryMatchResponse, matchLibrarySchema } from "../../validators/merchant";

const app = router();

// ─── Merchant: does the Blink Library already have this product? ─────
// Called while a merchant fills the manual "add product" form: a library hit
// goes live at once (no review), so we steer him to add it from the library.
const route = createRoute({
  method: "get",
  path: "/library/match",
  operationId: "matchMerchantLibrary",
  tags: ["merchant"],
  security: bearer,
  request: { query: matchLibrarySchema },
  responses: {
    200: json(LibraryMatchResponse),
    401: errorResponses[401],
    403: errorResponses[403],
  },
});

app.openapi(route, async (c) => {
  const { barcode, name, brand } = c.req.valid("query");
  // Published items only (the SQL function enforces it), best first.
  const hits = await matchLibrary({ barcode, name, brand }, 5);
  const matches = await withLibraryRows<any>(hits, LIBRARY_COLUMNS);
  return c.json({ matches }, 200);
});

export default app;
