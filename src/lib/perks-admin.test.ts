import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildBenefitWrite,
  buildChallengeInsert,
  canDeleteChallenge,
  checkChallengePatch,
  isHasParticipantsError,
  summarizeParticipants,
} from "./perks-admin";

const rider = {
  title: "Weekend Warrior",
  rules: "Do 25 trips",
  reward_amount: 2500,
  target_trips: 25,
  hour_from: null,
  hour_to: null,
  max_cancellations: null,
  starts_at: "2026-12-01T00:00:00.000Z",
  ends_at: "2026-12-15T00:00:00.000Z",
  is_active: true,
};
const agent = { ...rider, target_trips: undefined, target_operations: 20, operation_type: "deposit" };

describe("buildChallengeInsert", () => {
  it("accepts a valid rider challenge and defaults is_active", () => {
    const r = buildChallengeInsert("rider", { ...rider, is_active: undefined });
    assert.ok(r.ok);
    if (r.ok) assert.equal(r.value.is_active, true);
  });
  it("accepts a valid agent challenge", () => {
    assert.ok(buildChallengeInsert("agent", agent).ok);
  });
  it("refuses a reward above 50,000 or below 0", () => {
    assert.ok(!buildChallengeInsert("rider", { ...rider, reward_amount: 50_001 }).ok);
    assert.ok(!buildChallengeInsert("rider", { ...rider, reward_amount: -1 }).ok);
    assert.ok(buildChallengeInsert("rider", { ...rider, reward_amount: 50_000 }).ok);
    assert.ok(buildChallengeInsert("rider", { ...rider, reward_amount: 0 }).ok);
  });
  it("needs the audience's own target", () => {
    assert.ok(!buildChallengeInsert("rider", { ...rider, target_trips: 0 }).ok);
    assert.ok(!buildChallengeInsert("rider", { ...rider, target_trips: 2.5 }).ok);
    assert.ok(!buildChallengeInsert("agent", { ...agent, target_operations: undefined }).ok);
    assert.ok(!buildChallengeInsert("rider", { ...rider, target_operations: 5 }).ok);
  });
  it("needs both hours or neither, and end after start", () => {
    assert.ok(!buildChallengeInsert("rider", { ...rider, hour_from: 8 }).ok);
    assert.ok(buildChallengeInsert("rider", { ...rider, hour_from: 20, hour_to: 24 }).ok);
    assert.ok(!buildChallengeInsert("rider", { ...rider, hour_from: 24, hour_to: 24 }).ok);
    assert.ok(!buildChallengeInsert("rider", { ...rider, ends_at: rider.starts_at }).ok);
  });
});

describe("checkChallengePatch", () => {
  it("lets anything valid change while nobody joined", () => {
    const r = checkChallengePatch("rider", rider, { reward_amount: 3000, target_trips: 30 }, 0);
    assert.ok(r.ok);
  });
  it("freezes reward, target, start, hours and max cancellations once someone joined", () => {
    for (const patch of [
      { reward_amount: 3000 },
      { target_trips: 30 },
      { starts_at: "2026-12-02T00:00:00.000Z" },
      { hour_from: 8, hour_to: 12 },
      { max_cancellations: 3 },
    ]) {
      const r = checkChallengePatch("rider", rider, patch, 2);
      assert.ok(!r.ok && r.status === 409 && r.code === "has_participants", JSON.stringify(patch));
    }
  });
  it("freezes the agent operation type", () => {
    const r = checkChallengePatch("agent", agent, { operation_type: "withdrawal" }, 1);
    assert.ok(!r.ok && r.status === 409);
  });
  it("allows the same value, text edits and deactivating after a join", () => {
    const r = checkChallengePatch("rider", rider, { reward_amount: 2500, title: "New title", is_active: false }, 3);
    assert.ok(r.ok);
    if (r.ok) assert.deepEqual(r.value, { title: "New title", is_active: false });
  });
  it("lets the end date move later but never earlier once joined", () => {
    assert.ok(checkChallengePatch("rider", rider, { ends_at: "2026-12-20T00:00:00.000Z" }, 5).ok);
    const earlier = checkChallengePatch("rider", rider, { ends_at: "2026-12-10T00:00:00.000Z" }, 5);
    assert.ok(!earlier.ok && earlier.status === 409);
    assert.ok(checkChallengePatch("rider", rider, { ends_at: "2026-12-10T00:00:00.000Z" }, 0).ok);
  });
  it("rejects fields from the other audience and empty patches", () => {
    assert.ok(!checkChallengePatch("rider", rider, { target_operations: 4 }, 0).ok);
    assert.ok(!checkChallengePatch("rider", rider, {}, 0).ok);
  });
  it("still validates the merged row", () => {
    assert.ok(!checkChallengePatch("rider", rider, { ends_at: "2026-11-01T00:00:00.000Z" }, 0).ok);
    assert.ok(!checkChallengePatch("rider", rider, { reward_amount: 60_000 }, 0).ok);
  });
});

describe("delete, stats and DB guard", () => {
  it("refuses deleting a joined challenge", () => {
    assert.equal(canDeleteChallenge(0), null);
    const f = canDeleteChallenge(1);
    assert.ok(f && f.status === 409 && f.code === "has_participants");
  });
  it("counts joined, won and paid out per challenge", () => {
    const m = summarizeParticipants([
      { challenge_id: "a", status: "won", reward_amount: "2500.00" },
      { challenge_id: "a", status: "joined", reward_amount: null },
      { challenge_id: "a", status: "lost", reward_amount: null },
      { challenge_id: "b", status: "won", reward_amount: 800 },
    ]);
    assert.deepEqual(m.get("a"), { joined: 3, won: 1, paid_out: 2500 });
    assert.deepEqual(m.get("b"), { joined: 1, won: 1, paid_out: 800 });
  });
  it("recognises the trigger error", () => {
    assert.ok(isHasParticipantsError({ message: "has_participants" }));
    assert.ok(!isHasParticipantsError({ message: "other" }));
  });
});

describe("buildBenefitWrite", () => {
  it("checks the category against the audience", () => {
    assert.ok(buildBenefitWrite("rider", { partner_name: "P", offer_text: "O", category: "fuel" }, false).ok);
    assert.ok(!buildBenefitWrite("rider", { partner_name: "P", offer_text: "O", category: "telecom" }, false).ok);
    assert.ok(buildBenefitWrite("agent", { partner_name: "P", offer_text: "O", category: "telecom" }, false).ok);
  });
  it("requires names on create but not on patch", () => {
    assert.ok(!buildBenefitWrite("rider", { offer_text: "O" }, false).ok);
    assert.ok(buildBenefitWrite("rider", { is_active: false }, true).ok);
    assert.ok(!buildBenefitWrite("rider", { partner_name: " " }, true).ok);
  });
  it("ignores unknown columns", () => {
    const r = buildBenefitWrite("rider", { partner_name: "P", offer_text: "O", id: "x" }, false);
    assert.ok(r.ok && !("id" in r.value));
  });
});

describe("merchant audience", () => {
  const merchant = { ...rider, target_trips: undefined, target_orders: 30 };
  it("accepts a merchant challenge that targets orders", () => {
    assert.ok(buildChallengeInsert("merchant", merchant).ok);
  });
  it("refuses another audience's target", () => {
    assert.ok(!buildChallengeInsert("merchant", { ...merchant, target_trips: 5 }).ok);
    assert.ok(!buildChallengeInsert("rider", { ...rider, target_orders: 5 }).ok);
    assert.ok(!buildChallengeInsert("merchant", { ...merchant, target_orders: undefined }).ok);
  });
  it("freezes the target once a merchant joined", () => {
    const r = checkChallengePatch("merchant", merchant, { target_orders: 40 }, 1);
    assert.ok(!r.ok && r.status === 409);
  });
  it("uses the merchant benefit categories", () => {
    assert.ok(buildBenefitWrite("merchant", { partner_name: "P", offer_text: "O", category: "services" }, false).ok);
    assert.ok(!buildBenefitWrite("merchant", { partner_name: "P", offer_text: "O", category: "fuel" }, false).ok);
  });
});
