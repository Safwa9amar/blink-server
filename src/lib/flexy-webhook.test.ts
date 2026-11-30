import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import test from "node:test";
import type { SettleArgs } from "./flexy-dispatch";
import { createFlexyWebhook } from "./flexy-webhook";

const SECRET = "whsec";
const ID = "22222222-2222-4222-8222-222222222222";
const body = (status: string, rn = ID) => JSON.stringify({ payload: { id: 7, request_number: rn, phone_number: "771234567", value: 100, status } });
const sign = (raw: string) => createHmac("sha256", SECRET).update(raw).digest("hex");

function setup(settleImpl?: (id: string, a: SettleArgs) => Promise<any>) {
  const calls: { id: string; a: SettleArgs }[] = [];
  const app = createFlexyWebhook({
    secret: () => SECRET,
    settle: async (id, a) => {
      calls.push({ id, a });
      return settleImpl ? settleImpl(id, a) : { status: a.status === "sent" ? "sent" : "refunded", changed: true, refunded: a.status !== "sent", conflict: false };
    },
  });
  const post = (raw: string, sig?: string) => app.request("/chargily-pro", { method: "POST", body: raw, headers: { "X-Signature": sig ?? sign(raw), "Content-Type": "application/json" } });
  return { calls, post, app };
}

test("rejects a bad or missing signature and settles nothing", async () => {
  const { calls, post } = setup();
  const raw = body("failed");
  assert.equal((await post(raw, "deadbeef")).status, 401);
  assert.equal((await post(raw, "")).status, 401);
  assert.equal((await post(raw + " ")).status, 200); // signed over the exact bytes it carries
  assert.equal(calls.length, 1);
});

test("503 while the webhook secret is not configured", async () => {
  const app = createFlexyWebhook({ secret: () => undefined, settle: async () => ({}) as any });
  assert.equal((await app.request("/chargily-pro", { method: "POST", body: "{}" })).status, 503);
});

test("signed sent / failed events settle the order", async () => {
  const { calls, post } = setup();
  assert.equal((await post(body("sent"))).status, 200);
  assert.equal((await post(body("failed"))).status, 200);
  assert.deepEqual(calls.map((c) => [c.id, c.a.status]), [[ID, "sent"], [ID, "failed"]]);
});

test("a retried delivery is a no-op for the money (settle is idempotent) and still 200", async () => {
  const { post, calls } = setup(async () => ({ status: "refunded", changed: false, refunded: false, conflict: false }));
  const r = await post(body("failed"));
  assert.equal(r.status, 200);
  assert.equal(calls.length, 1);
});

test("unreadable body 400; foreign request_number and unknown order are acknowledged (no retry storm)", async () => {
  const { post, calls } = setup(async () => { throw new Error("POS|order_not_found|Order not found"); });
  assert.equal((await post("nope")).status, 400);
  const foreign = await post(body("sent", "ORDER-0001"));
  assert.equal(foreign.status, 200);
  assert.equal(calls.length, 0);
  const missing = await post(body("sent"));
  assert.equal(missing.status, 200);
  assert.equal(((await missing.json()) as any).reason, "order_not_found");
});

test("a database failure answers 500 so Chargily retries", async () => {
  const { post } = setup(async () => { throw new Error("connection reset"); });
  assert.equal((await post(body("failed"))).status, 500);
});
