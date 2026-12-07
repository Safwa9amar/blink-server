// POS "sales" endpoints — mounted at /pos/sales (routes/pos/index.ts).
// Conventions + helpers: ../README.md.
import { router } from "../../../openapi";
import complete from "./complete";
import list from "./list";
import packs from "./packs";
import returns from "./returns";

const app = router();
app.route("/", complete);
app.route("/", packs); // before list: /packs must not match /{id}
app.route("/", returns);
app.route("/", list);

export default app;
