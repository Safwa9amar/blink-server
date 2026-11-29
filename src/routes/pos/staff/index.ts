// /pos/staff/* — till unlock/lock and staff CRUD (owner or manager).
import { router } from "../../../openapi";
import crud from "./crud";
import unlock from "./unlock";

const app = router();
// Fixed paths (/pick, /unlock, /lock) before /{id}.
app.route("/", unlock);
app.route("/", crud);

export default app;
