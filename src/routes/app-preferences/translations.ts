import { liveText, translationsAnswer } from "../../lib/app-text-live";
import { createRoute, errorResponses, json, router } from "../../openapi";
import { TranslationsQuery, TranslationsResponse } from "../../validators/app-preferences";

const app = router();

// ─── GET /app-preferences/translations ───────────────────────────────
// Published text overrides, whole. The app keeps them on the phone and applies
// them at its next launch; it never waits for this call.
app.openapi(
  createRoute({
    method: "get",
    path: "/translations",
    operationId: "getAppTranslations",
    tags: ["app-preferences"],
    request: { query: TranslationsQuery },
    responses: { 200: json(TranslationsResponse), 400: errorResponses[400] },
  }),
  async (c) => c.json(translationsAnswer(await liveText(), c.req.valid("query").version), 200)
);

export default app;
