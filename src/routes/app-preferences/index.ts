import { auth } from "../../middleware/auth";
import { router } from "../../openapi";
import admin from "./admin";
import translations from "./translations";
import { adminTutorials, publicTutorials } from "./tutorials";

// App preferences (spec: blink/docs/superpowers/specs/
// 2026-12-02-app-preferences-translations-design.md). `GET /translations` is
// public (the app calls it before login); everything under /admin is staff.
const app = router();

app.route("/", translations);
app.route("/", publicTutorials);
app.use("/admin/*", auth);
app.route("/", admin);
app.route("/", adminTutorials);

export default app;
