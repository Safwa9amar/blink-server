// POS "repairs" endpoints (domain D4). Mounted at /pos/repairs (routes/pos/index.ts).
// Conventions + helpers: ../README.md. Rules: src/lib/pos-repairs.ts. SQL: …_pos_repairs.sql.
// Static paths (/purchases, /stats, /options) are registered before the /{id} routes.
import { errorHandler } from "../../../middleware/error-handler";
import { router } from "../../../openapi";
import jobs from "./jobs";
import purchases from "./purchases";
import { RepairError } from "./shared";
import stats from "./stats";

const app = router();

// Business-rule failures (RepairError) become their 4xx/501; everything else falls through to the global handler.
app.onError((err, c) => {
  if (err instanceof RepairError) {
    return c.json({ error: err.message, ...(err.code ? { code: err.code } : {}) }, err.status as any);
  }
  return errorHandler(err, c);
});

app.route("/", purchases);
app.route("/", stats);
app.route("/", jobs);

export default app;
