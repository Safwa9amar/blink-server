import { Hono, type Context } from "hono";
import { env } from "../../config/env";
import { requireCronSecret } from "../library/shared";
import { processDueScheduledNotifications } from "../../lib/scheduled-notifications";
import { processNewsCron } from "../../lib/news-cron";
import { evaluateAlerts } from "../../lib/alerts";
import { pollEmailInbox } from "../../lib/email/imap";
import { runMerchantInsights } from "../merchant/strategy-shared";
import { processBundleTimeouts } from "../../lib/bundle-timeouts";
import { expireStale } from "../../lib/payments/service";
import { sweepOrderPayments } from "../../lib/order-payments";
import { processSearchTimeouts } from "../../lib/search-timeouts";
import { reconcileOpenOrders } from "../../lib/flexy-orders";
import { liveAlertDeps, maybeRunOfflineCheck, noteOfflineCheckRan, runOfflineCheck } from "../../lib/pos-offline-notify";

// External cron entrypoints. NOT behind `auth` (a cron caller has no JWT) —
// guarded by CRON_SECRET via the `x-cron-secret` header instead. Driven by
// cPanel Cron Jobs (Passenger spins down idle, so in-process node-cron is
// unreliable in production).
const app = new Hono();

// Every successful cron call also gives the POS offline check a chance to run (at most once per 15 minutes), so
// owner alerts do not depend on its own scheduled job existing. See maybeRunOfflineCheck.
app.use("*", async (c, next) => {
  await next();
  if (c.res.status === 200 && !c.req.path.endsWith("/pos-offline-check")) maybeRunOfflineCheck();
});

// POST /cron/scheduled-notifications — fire every scheduled broadcast whose time
// has come. Idempotent + safe to overlap (rows are claimed atomically). Wire a
// cPanel Cron Job to hit this every minute:
//   * * * * * curl -sS -X POST https://blink.greenpedal.net/cron/scheduled-notifications -H "x-cron-secret: $CRON_SECRET"
app.post("/scheduled-notifications", requireCronSecret, async (c) => {
  const result = await processDueScheduledNotifications();
  return c.json(result);
});

// POST /cron/news — publish due scheduled posts, deliver publish-pushes, and
// auto-unpublish expired ones. Wire a cPanel Cron Job to hit this every minute:
//   * * * * * curl -sS -X POST https://blink.greenpedal.net/cron/news -H "x-cron-secret: $CRON_SECRET"
app.post("/news", requireCronSecret, async (c) => {
  const result = await processNewsCron();
  return c.json(result);
});

// POST /cron/payments-expire — close gateway payments past their expiry (after one last
// provider check). Safe to overlap. Every few minutes:
//   */5 * * * * curl -sS -X POST https://blink.greenpedal.net/cron/payments-expire -H "x-cron-secret: $CRON_SECRET"
app.post("/payments-expire", requireCronSecret, async (c) => {
  return c.json(await expireStale());
});

// POST /cron/flexy-reconcile — re-check Flexy / card orders still pending or unknown after 2 min with Chargily
// Pro (refunds on a confirmed failure, never on a doubt). Idempotent. Every few minutes:
//   */3 * * * * curl -sS -X POST https://blink.greenpedal.net/cron/flexy-reconcile -H "x-cron-secret: $CRON_SECRET"
app.post("/flexy-reconcile", requireCronSecret, async (c) => {
  return c.json(await reconcileOpenOrders(undefined, 100));
});

// POST /cron/alerts — evaluate alert rules against live metrics, open/resolve events.
// Wire a cPanel Cron Job to hit this every minute:
//   * * * * * curl -sS -X POST https://blink.greenpedal.net/cron/alerts -H "x-cron-secret: $CRON_SECRET"
app.post("/alerts", requireCronSecret, async (c) => {
  const result = await evaluateAlerts();
  return c.json(result);
});

// POST /cron/email-poll — pull UNSEEN customer mail from the IMAP mailbox into
// email_threads / email_messages. Idempotent (unique Message-ID + \Seen flag),
// so overlapping runs are safe. No-ops when IMAP isn't configured. Wire a cPanel
// Cron Job to hit this every couple of minutes:
//   */2 * * * * curl -sS -X POST https://blink.greenpedal.net/cron/email-poll -H "x-cron-secret: $CRON_SECRET"
app.post("/email-poll", requireCronSecret, async (c) => {
  const result = await pollEmailInbox();
  return c.json(result);
});

// POST /cron/merchant-insights — weekly "Efficiency" nudges for every active
// store (idempotent per store/action/week). Wire hourly or daily:
//   0 9 * * * curl -sS -X POST https://blink.greenpedal.net/cron/merchant-insights -H "x-cron-secret: $CRON_SECRET"
app.post("/merchant-insights", requireCronSecret, async (c) => {
  const result = await runMerchantInsights();
  return c.json(result);
});

// POST /cron/bundle-timeouts — a store that hasn't answered a multi-store
// checkout order within 10 minutes hands it to a Blink shopper (same patch as a
// `too_busy` rejection), so the rest of the checkout isn't held up. It's
// idempotent because only `pending` orders are touched. Wire a cPanel Cron Job
// to hit this every minute:
//   * * * * * curl -sS -X POST https://blink.greenpedal.net/cron/bundle-timeouts -H "x-cron-secret: $CRON_SECRET"
app.post("/bundle-timeouts", requireCronSecret, async (c) => {
  const result = await processBundleTimeouts();
  return c.json(result);
});

// POST /cron/search-timeouts — a courier request no rider took within 20
// minutes of going live, or a ride within 10, is canceled (cancel_reason
// no_rider) and the customer is told, instead of searching forever.
// Idempotent (only unclaimed `searching` rows are touched). GET /orders and
// GET /orders/{id} also expire lazily. Wire a cPanel Cron Job to hit this
// every minute:
//   * * * * * curl -sS -X POST https://blink.greenpedal.net/cron/search-timeouts -H "x-cron-secret: $CRON_SECRET"
// POST /cron/courier-timeouts is the same job under its earlier name, so
// existing cron entries keep working.
// The same run also sweeps the Blink Cash order holds (see /cron/order-payments), so the per-minute cron
// already wired for timeouts keeps every hold settled without a new cron entry.
const searchTimeouts = async (c: Context) => {
  const result = await processSearchTimeouts();
  return c.json({ ...result, order_payments: await sweepOrderPayments() });
};
app.post("/search-timeouts", requireCronSecret, searchTimeouts);
app.post("/courier-timeouts", requireCronSecret, searchTimeouts);

// POST /cron/order-payments — safety net for Blink Cash orders: captures / releases the holds of orders that
// reached delivered / canceled / merchant_rejected but were not settled by the status write's own call (a crash
// in between, a path nobody hooked). Idempotent (blink_cash_order_settle_pending, also run by pg_cron).
//   * * * * * curl -sS -X POST https://blink.greenpedal.net/cron/order-payments -H "x-cron-secret: $CRON_SECRET"
app.post("/order-payments", requireCronSecret, async (c) => c.json(await sweepOrderPayments()));

// POST /cron/pos-offline-check — tills that went quiet without a clean close: app notification + POS bell at 12 h,
// plus SMS at the last warning (60 h) and when selling stops (72 h). Each level fires once per outage
// (pos_devices.alert_state); overlapping runs are safe (conditional update). Wire a cPanel Cron Job every 15 minutes:
//   */15 * * * * curl -sS -X POST https://blink.greenpedal.net/cron/pos-offline-check -H "x-cron-secret: $CRON_SECRET"
// Unlike the shared guard (a no-op when CRON_SECRET is empty), this route refuses to run without a secret: it sends SMS.
app.post("/pos-offline-check", async (c, next) => {
  if (!env.CRON_SECRET) return c.json({ error: "CRON_SECRET is not configured on this server.", code: "cron_secret_not_configured" }, 503);
  await next();
}, requireCronSecret, async (c) => {
  noteOfflineCheckRan();
  return c.json(await runOfflineCheck(liveAlertDeps()));
});

export default app;
