// /pos/auth/* — sign-in (public: send-otp, verify-otp, oauth, select-store, handoff, refresh, onboarding*)
// and session (bearer: logout, switch-store). `GET /pos/me` is mounted by ../index.ts.
import { router } from "../../../openapi";
import oauth from "./oauth";
import onboarding from "./onboarding";
import otp from "./otp";
import session from "./session";

const app = router();
app.route("/", otp);
app.route("/", oauth);
app.route("/", onboarding);
app.route("/", session);

export default app;
