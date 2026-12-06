import { Hono } from "hono";
import { auth, requireStaff, type AuthEnv } from "../../middleware/auth";
import threads from "./threads";
import chat from "./chat";
import models from "./models";
import actions from "./actions";

// Staff AI assistant (dashboard chat). Plain Hono, NOT in the OpenAPI spec.
//   GET  /assistant/config
//   GET  /assistant/mcp-tools         (staff MCP tool catalog)
//   GET  /assistant/models            (super_admin)
//   GET|POST /assistant/threads, PATCH|DELETE /assistant/threads/:id
//   GET  /assistant/threads/:id/messages
//   POST /assistant/threads/:id/chat  (SSE)
//   POST /assistant/threads/:id/actions/:callId  (confirm/cancel a proposed change)
const app = new Hono<AuthEnv>();

app.use("/*", auth);
app.use("/*", requireStaff());

app.route("/", models);
app.route("/", threads);
app.route("/", chat);
app.route("/", actions);

export default app;
