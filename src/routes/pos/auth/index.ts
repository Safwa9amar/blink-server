// /pos/auth/* — sign-in (public: send-otp, verify-otp, select-store, handoff, refresh)
// and session (bearer: logout, switch-store). `GET /pos/me` is mounted by ../index.ts.
import { router } from "../../../openapi";
import otp from "./otp";
import session from "./session";

const app = router();
app.route("/", otp);
app.route("/", session);

export default app;
