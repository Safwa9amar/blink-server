// POS cash drawer — mounted at /pos/cash (routes/pos/index.ts). Sessions opened / closed by a till, cash in / out.
// The three POSTs are on the api.call allowlist (lib/pos-sync-api-call.ts): the till chooses every id, so a replay is harmless.
import { router } from "../../../openapi";
import movements from "./movements";
import sessions from "./sessions";

const app = router();

app.route("/", sessions);
app.route("/", movements);

export default app;
