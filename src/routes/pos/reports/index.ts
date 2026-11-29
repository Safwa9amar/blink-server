// POS "reports" endpoints (domain D5) — mounted at /pos/reports (routes/pos/index.ts).
// Stats / home figures (SQL: pos_stats), sales history, AI business report + its history.
import { router } from "../../../openapi";
import ai from "./ai";
import history from "./history";
import sales from "./sales";
import stats from "./stats";

const app = router();

app.route("/", stats);
app.route("/", sales);
app.route("/", ai);
app.route("/", history);

export default app;
