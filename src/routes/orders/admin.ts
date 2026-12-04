// Staff (console) endpoints on orders, mounted first in ./index.ts at
// /orders/admin/*. Tagged admin-orders (kept out of the mobile client). The
// staff-role guard sits on the whole prefix, ahead of every route and body
// validation, so a customer / rider / unprivileged account gets 403 and
// nothing else; `/admin/...` never reaches `/{id}`.
import { router } from "../../openapi";
import riders from "./admin-riders";
import offer from "./admin-offer";
import cancel from "./admin-cancel";
import status from "./admin-status";
import compensate from "./admin-compensate";
import notes from "./admin-notes";
import { opsStaff } from "./admin-shared";

const app = router();

app.use("/admin/*", opsStaff);

app.route("/", riders);
app.route("/", offer);
app.route("/", cancel);
app.route("/", status);
app.route("/", compensate);
app.route("/", notes);

export default app;
