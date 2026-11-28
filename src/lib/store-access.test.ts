import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  canSeeCatalog,
  claimOutcome,
  nextStatusForAction,
  pickStrongerStatus,
  requestTransition,
  resolveStoreAccess,
} from "./store-access";

const priv = { owner_id: "owner", visibility: "private" as const };
const pub = { owner_id: "owner", visibility: "public" as const };

describe("resolveStoreAccess", () => {
  it("owner always wins", () => {
    assert.equal(resolveStoreAccess(priv, "owner", null), "owner");
    assert.equal(resolveStoreAccess(pub, "owner", null), "owner");
  });
  it("public store is public; missing visibility counts as public", () => {
    assert.equal(resolveStoreAccess(pub, "u1", null), "public");
    assert.equal(resolveStoreAccess({ owner_id: "owner" }, "u1", null), "public");
    assert.equal(resolveStoreAccess(pub, null, null), "public");
  });
  it("private with no row is none", () => {
    assert.equal(resolveStoreAccess(priv, "u1", null), "none");
    assert.equal(resolveStoreAccess(priv, null, null), "none");
  });
  it("private maps each status through", () => {
    for (const s of ["member", "pending", "declined", "blocked"] as const) {
      assert.equal(resolveStoreAccess(priv, "u1", s), s);
    }
  });
});

describe("canSeeCatalog", () => {
  it("only owner, public and member", () => {
    assert.deepEqual(
      (["owner", "public", "member", "pending", "declined", "blocked", "none"] as const).map(canSeeCatalog),
      [true, true, true, false, false, false, false]
    );
  });
});

describe("pickStrongerStatus", () => {
  it("blocked > member > pending > declined", () => {
    assert.equal(pickStrongerStatus("declined", "pending"), "pending");
    assert.equal(pickStrongerStatus("pending", "member"), "member");
    assert.equal(pickStrongerStatus("member", "blocked"), "blocked");
    assert.equal(pickStrongerStatus("blocked", "member"), "blocked");
    assert.equal(pickStrongerStatus("declined", "declined"), "declined");
  });
});

describe("nextStatusForAction", () => {
  it("approve / decline only from pending", () => {
    assert.equal(nextStatusForAction("pending", "approve"), "member");
    assert.equal(nextStatusForAction("pending", "decline"), "declined");
    for (const s of ["member", "declined", "blocked"] as const) {
      assert.equal(nextStatusForAction(s, "approve"), null);
      assert.equal(nextStatusForAction(s, "decline"), null);
    }
  });
  it("unblock only from blocked, deleting the row", () => {
    assert.equal(nextStatusForAction("blocked", "unblock"), "delete");
    for (const s of ["member", "pending", "declined"] as const) {
      assert.equal(nextStatusForAction(s, "unblock"), null);
    }
  });
  it("block from any but blocked", () => {
    for (const s of ["member", "pending", "declined"] as const) {
      assert.equal(nextStatusForAction(s, "block"), "blocked");
    }
    assert.equal(nextStatusForAction("blocked", "block"), null);
  });
});

describe("requestTransition", () => {
  it("none and declined become pending", () => {
    assert.equal(requestTransition(null), "pending");
    assert.equal(requestTransition("declined"), "pending");
  });
  it("pending and member are noops, blocked stays blocked", () => {
    assert.equal(requestTransition("pending"), "noop");
    assert.equal(requestTransition("member"), "noop");
    assert.equal(requestTransition("blocked"), "blocked");
  });
});

describe("claimOutcome", () => {
  it("claims only when no error and a row came back", () => {
    assert.equal(claimOutcome(null, 1), "claimed");
    assert.equal(claimOutcome(null, 0), "reread");
    assert.equal(claimOutcome({ message: "x" }, 1), "reread");
  });
});
