import { env } from "../../config/env";
import { auth, requireRole } from "../../middleware/auth";
import { router } from "../../openapi";
import overview from "./overview";
import apply from "./apply";
import admin from "./admin";

const app = router();

app.use("/*", auth);
// /referrals/admin/* is the staff console (each route carries requireStaffRole);
// everything else is the customer app.
app.use("/*", async (c, next) => {
  const p = c.req.path;
  if (p === `${env.BASE_PATH}/referrals/admin` || p.startsWith(`${env.BASE_PATH}/referrals/admin/`)) return next();
  return requireRole("customer")(c, next);
});

app.route("/", overview);
app.route("/", apply);
app.route("/", admin);

export default app;
