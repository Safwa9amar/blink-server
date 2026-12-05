import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createThrottle } from "./throttle";

describe("createThrottle", () => {
  it("allows `limit` hits per window per key, then reports the wait", () => {
    let now = 1_000_000;
    const t = createThrottle(2, 60_000, () => now);
    assert.equal(t.hit("a"), 0);
    assert.equal(t.hit("a"), 0);
    assert.equal(t.hit("a"), 60);
    assert.equal(t.hit("b"), 0);
    now += 30_000;
    assert.equal(t.hit("a"), 30);
    now += 31_000;
    assert.equal(t.hit("a"), 0);
  });
  it("release gives the hit back", () => {
    const t = createThrottle(1, 60_000);
    assert.equal(t.hit("k"), 0);
    t.release("k");
    assert.equal(t.hit("k"), 0);
  });
});
