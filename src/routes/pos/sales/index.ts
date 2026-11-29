// POS "sales" endpoints — mounted at /pos/sales (routes/pos/index.ts).
// Conventions + helpers: ../README.md.
import { router } from "../../../openapi";
import complete from "./complete";
import list from "./list";

const app = router();
app.route("/", complete);
app.route("/", list);

export default app;
