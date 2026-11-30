// What a verified Chargily Pro webhook does (kept separate from the route so it is testable with a fake settle).
import type { ProWebhookPayload } from "./chargily-pro";
import type { SettleFn } from "./flexy-dispatch";
import { verdictFromProvider } from "./flexy";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type WebhookOutcome = { handled: boolean; reason?: "not_ours" | "order_not_found"; status?: string };

/** The settle function raises POS|order_not_found for an unknown id; that is not worth a retry. */
export async function handleProWebhook(p: ProWebhookPayload, settle: SettleFn): Promise<WebhookOutcome> {
  // request_number = our order uuid; anything else belongs to someone else's request (shared account / manual test).
  if (!UUID.test(p.request_number)) return { handled: false, reason: "not_ours" };
  const verdict = verdictFromProvider(p.status);
  try {
    const r = await settle(p.request_number.toLowerCase(), { status: verdict, provider_status: p.status, payload: { webhook: { id: (p as any).id ?? null, status: p.status } } });
    return { handled: true, status: r.status };
  } catch (e) {
    if (/order_not_found/.test(e instanceof Error ? e.message : String(e))) return { handled: false, reason: "order_not_found" };
    throw e;
  }
}

// ─── The route (a factory so tests inject the secret and a fake settle) ─────

import { Hono } from "hono";
import { parseProWebhook, verifyProWebhook } from "./chargily-pro";

/**
 * POST /chargily-pro. X-Signature = hex HMAC-SHA256 of the RAW body with the account secret.
 * 401 bad signature, 400 unreadable, 200 for everything handled or not worth a retry, 500 when settling
 * failed (Chargily retries up to 5 times; settle is idempotent so a retry is safe).
 */
export function createFlexyWebhook(deps: { secret: () => string | undefined; settle: SettleFn }) {
  const app = new Hono();
  app.post("/chargily-pro", async (c) => {
    const secret = deps.secret();
    if (!secret) return c.json({ error: "flexy_unavailable" }, 503);
    const raw = await c.req.text(); // the signature covers the exact bytes
    if (!verifyProWebhook(raw, c.req.header("X-Signature"), secret)) return c.json({ error: "Invalid signature" }, 401);
    const payload = parseProWebhook(raw);
    if (!payload) return c.json({ error: "Unreadable event" }, 400);
    try {
      return c.json({ received: true, ...(await handleProWebhook(payload, deps.settle)) }, 200);
    } catch (e) {
      console.error("[flexy] webhook settle failed:", e instanceof Error ? e.message : e);
      return c.json({ error: "settle_failed" }, 500);
    }
  });
  return app;
}
