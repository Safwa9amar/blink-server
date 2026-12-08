import {
  getNotificationPreferences,
  saveNotificationPreferences,
} from "../../lib/notification-preferences";
import { bearer, createRoute, errorResponses, json, router } from "../../openapi";
import {
  NotificationPreferencesSchema,
  updateNotificationPreferencesSchema,
} from "../../validators/notifications";

const app = router();

// ─── Notification settings ───────────────────────────────────────────
// What the Notifications settings screen shows and saves. No saved row reads as
// everything on. Security alerts are not here: they always reach the user.
const getRoute = createRoute({
  method: "get",
  path: "/preferences",
  operationId: "getNotificationPreferences",
  tags: ["notifications"],
  security: bearer,
  responses: { 200: json(NotificationPreferencesSchema), 401: errorResponses[401] },
});

app.openapi(getRoute, async (c) => {
  const user = c.get("user");
  return c.json(await getNotificationPreferences(user.id), 200);
});

const updateRoute = createRoute({
  method: "patch",
  path: "/preferences",
  operationId: "updateNotificationPreferences",
  tags: ["notifications"],
  security: bearer,
  request: { body: { ...json(updateNotificationPreferencesSchema), required: true } },
  responses: {
    200: json(NotificationPreferencesSchema),
    400: errorResponses[400],
    401: errorResponses[401],
  },
});

app.openapi(updateRoute, async (c) => {
  const user = c.get("user");
  const patch = c.req.valid("json");
  const saved = await saveNotificationPreferences(user.id, patch);
  if (!saved.ok) return c.json({ error: saved.error }, 400);
  return c.json(saved.prefs, 200);
});

export default app;
