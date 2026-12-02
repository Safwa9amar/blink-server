import { auth } from "../../middleware/auth";
import { router } from "../../openapi";
import admin from "./admin";
import translations from "./translations";

// App preferences (spec: blink/docs/superpowers/specs/
// 2026-12-02-app-preferences-translations-design.md). `GET /translations` is
// public (the app calls it before login); everything under /admin is staff.
const app = router();

app.route("/", translations);
app.use("/admin/*", auth);
app.route("/", admin);

export default app;
