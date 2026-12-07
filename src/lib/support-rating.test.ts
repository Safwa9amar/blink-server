import { test } from "node:test";
import assert from "node:assert/strict";
import { rateConversationSchema } from "../validators/support-chat";

test("rating accepts 1-5 integers with optional comment", () => {
  assert.ok(rateConversationSchema.safeParse({ rating: 1 }).success);
  assert.ok(rateConversationSchema.safeParse({ rating: 5, comment: "great" }).success);
});

test("rating rejects out-of-range, non-integer and long comments", () => {
  assert.equal(rateConversationSchema.safeParse({ rating: 0 }).success, false);
  assert.equal(rateConversationSchema.safeParse({ rating: 6 }).success, false);
  assert.equal(rateConversationSchema.safeParse({ rating: 3.5 }).success, false);
  assert.equal(rateConversationSchema.safeParse({ rating: 3, comment: "x".repeat(501) }).success, false);
  assert.ok(rateConversationSchema.safeParse({ rating: 3, comment: "x".repeat(500) }).success);
});

test("messages-list `after` cursor: message id or ISO time, nothing else", async () => {
  const { parseMessageCursor } = await import("./support-chat");
  const id = "0b9c1f0e-3b6a-4a8e-9a39-2f1d6c1e7a11";
  assert.deepEqual(parseMessageCursor(id), { time: null, id });
  assert.deepEqual(parseMessageCursor("2026-01-02T03:04:05.678Z"), { time: "2026-01-02T03:04:05.678Z", id: null });
  assert.equal(parseMessageCursor("yesterday"), null);
  assert.equal(parseMessageCursor("2026-13-45T00:00:00Z"), null);
  assert.equal(parseMessageCursor("1; drop table"), null);
});
