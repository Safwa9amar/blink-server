import { auth } from "../../middleware/auth";
import { router } from "../../openapi";
import benefits from "./benefits";
import challenges from "./challenges";

// Staff console for rider / agent perks, mounted at /perks/admin. Every route
// carries requireStaffRole("ops_admin"); orval skips the admin-* tag.
const app = router();

app.use("/*", auth);

app.route("/", challenges);
app.route("/", benefits);

export default app;
