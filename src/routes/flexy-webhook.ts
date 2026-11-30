// Chargily Pro -> us: POST /webhooks/chargily-pro (NOT in OpenAPI, no bearer). Register
// {PUBLIC_API_URL}{BASE_PATH}/webhooks/chargily-pro in the Chargily Pro dashboard; the logic is in lib/flexy-webhook.ts.
import { env } from "../config/env";
import { settleOrder } from "../lib/flexy-orders";
import { createFlexyWebhook } from "../lib/flexy-webhook";

export default createFlexyWebhook({ secret: () => env.CHARGILY_PRO_WEBHOOK_SECRET, settle: settleOrder });
