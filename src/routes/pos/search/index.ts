// POS global search — mounted at /pos/search (routes/pos/index.ts).
//   GET /pos/search        one query across the store's records
//   GET /pos/search/peek   key fields of one hit
import { router } from "../../../openapi";
import peek from "./peek";
import query from "./query";

const app = router();

// Static "/peek" before anything parameterised.
app.route("/", peek);
app.route("/", query);

export default app;
