import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { afterHeartbeat, afterPush, runOfflineCheck, type AlertDeps, type Candidate, type SyncDeps } from "./pos-offline-notify";

const NOW = new Date("2026-12-10T10:00:00.000Z");
const LIMITS = { warn_h: 12, block_h: 72 };

const cand = (over: Partial<Candidate> = {}): Candidate => ({
  id: "d1",
  store_id: "s1",
  name: "Till 2",
  lang: "fr",
  last_seen_at: new Date(NOW.getTime() - 13 * 3_600_000).toISOString(),
  closed_cleanly: false,
  pending_count: 212,
  alert_state: "none",
  quiet_open_min: 14 * 60,
  last_check_at: new Date(NOW.getTime() - 15 * 60_000).toISOString(),
  sms_sent: 0,
  outage_started_at: null,
  retired_at: null,
  store: { owner_id: "u1", name: "Shop", hours: null, is_open: true, manual_override: false },
  ...over,
});

function deps(rows: Candidate[], over: Partial<AlertDeps> = {}) {
  const log = { claims: [] as { id: string; expected: string; patch: Record<string, unknown> }[], notes: [] as { kind: string; event: string; push: boolean; userId: string }[], sms: [] as { userId: string; text: string }[] };
  const d: AlertDeps = {
    now: () => NOW,
    limits: LIMITS,
    loadCandidates: async () => ({ rows, skipped: 0 }),
    claim: async (row, patch) => {
      log.claims.push({ id: row.id, expected: row.alert_state, patch });
      return true;
    },
    notify: async (n) => {
      log.notes.push({ kind: n.payload.kind, event: n.payload.event, push: n.push, userId: n.userId });
      return true;
    },
    sendSms: async (userId, text) => {
      log.sms.push({ userId, text });
      return true;
    },
    ...over,
  };
  return { d, log };
}

describe("runOfflineCheck", () => {
  it("raises the 12 h warning: app notification with push, no SMS, state claimed first", async () => {
    const { d, log } = deps([cand()]);
    const r = await runOfflineCheck(d);
    assert.deepEqual(r.fired, [{ device_id: "d1", level: "warned" }]);
    assert.equal(log.claims.length, 1);
    assert.equal(log.claims[0].patch.alert_state, "warned");
    assert.equal(log.notes.length, 1);
    assert.deepEqual([log.notes[0].kind, log.notes[0].event, log.notes[0].push, log.notes[0].userId], ["pos_offline", "warned", true, "u1"]);
    assert.equal(log.sms.length, 0);
  });

  it("texts the owner at the last warning, in Arabic whatever the till's language, and counts it", async () => {
    const row = cand({ lang: "fr", last_seen_at: new Date(NOW.getTime() - 61 * 3_600_000).toISOString(), alert_state: "warned", quiet_open_min: 61 * 60 });
    const { d, log } = deps([row]);
    await runOfflineCheck(d);
    assert.equal(log.sms.length, 1);
    assert.ok(log.sms[0].text.includes("بلينك") && !log.sms[0].text.includes("Blink"));
    assert.ok(/[؀-ۿ]/.test(log.sms[0].text), "Arabic text");
    assert.equal(log.claims[0].patch.sms_sent, 1);
  });

  it("does not text when the gateway refuses, and still notifies", async () => {
    const row = cand({ last_seen_at: new Date(NOW.getTime() - 73 * 3_600_000).toISOString(), alert_state: "last_warning", sms_sent: 1, quiet_open_min: 73 * 60 });
    const { d, log } = deps([row], { sendSms: async () => false });
    const r = await runOfflineCheck(d);
    assert.equal(r.fired[0].level, "blocked");
    assert.equal(log.notes.length, 1);
  });

  it("skips a till another cron run already claimed", async () => {
    const { d, log } = deps([cand()], { claim: async () => false });
    const r = await runOfflineCheck(d);
    assert.deepEqual(r.fired, []);
    assert.equal(log.notes.length, 0);
  });

  it("puts the state back when the notification could not be saved, so the next tick retries", async () => {
    const claims: Record<string, unknown>[] = [];
    const { d } = deps([cand()], {
      claim: async (_row, patch) => {
        claims.push(patch);
        return true;
      },
      notify: async () => false,
    });
    const r = await runOfflineCheck(d);
    assert.deepEqual(r.fired, []);
    assert.equal(claims.length, 2);
    assert.equal(claims[1].alert_state, "none");
  });

  it("sends nothing for a store without an owner, but still records the quiet minutes", async () => {
    const { d, log } = deps([cand({ store: { owner_id: null, name: "Shop", hours: null, is_open: true, manual_override: false } })]);
    const r = await runOfflineCheck(d);
    assert.deepEqual(r.fired, []);
    assert.equal(log.notes.length, 0);
    assert.equal(log.claims.length, 1);
  });

  it("holds every announcement while the store is closed by its schedule", async () => {
    const shut = { owner_id: "u1", name: "Shop", is_open: true, manual_override: false, hours: Object.fromEntries(["sat", "sun", "mon", "tue", "wed", "thu", "fri"].map((k) => [k, { enabled: false, shifts: [] }])) };
    const { d, log } = deps([cand({ store: shut })]);
    const r = await runOfflineCheck(d);
    assert.deepEqual(r.fired, []);
    assert.equal(log.notes.length, 0);
  });

  it("leaves a retired till without an alert alone, and one silent for 14 days past the block", async () => {
    const old = new Date(NOW.getTime() - (72 + 14 * 24 + 1) * 3_600_000).toISOString();
    const { d, log } = deps([cand({ retired_at: NOW.toISOString() }), cand({ id: "d2", last_seen_at: old })]);
    const r = await runOfflineCheck(d);
    assert.equal(r.checked, 0);
    assert.equal(log.claims.length, 0);
  });

  it("writes nothing for a till whose computed state equals the stored one", async () => {
    // quiet but the store is closed by its schedule: minutes unchanged, nothing to announce
    const shut = { owner_id: "u1", name: "Shop", is_open: true, manual_override: false, hours: Object.fromEntries(["sat", "sun", "mon", "tue", "wed", "thu", "fri"].map((k) => [k, { enabled: false, shifts: [] }])) };
    const { d, log } = deps([cand({ store: shut })]);
    const r = await runOfflineCheck(d);
    assert.equal(r.checked, 1);
    assert.equal(log.claims.length, 0);
  });

  it("reports how many tills the cap left for the next run", async () => {
    const { d } = deps([cand()], { loadCandidates: async (_c, limit) => ({ rows: [cand()], skipped: 7 + limit - limit }) });
    assert.equal((await runOfflineCheck(d)).skipped, 7);
  });

  it("closes the outage of a retired till without a notification", async () => {
    const { d, log } = deps([cand({ retired_at: NOW.toISOString(), alert_state: "warned" })]);
    await runOfflineCheck(d);
    assert.equal(log.claims[0].patch.alert_state, "none");
    assert.equal(log.notes.length, 0);
  });
});

function syncDeps(over: Partial<SyncDeps> = {}) {
  const log = { updates: [] as Record<string, unknown>[], notes: [] as { kind: string; event: string; push: boolean; title: string }[] };
  const d: SyncDeps = {
    now: () => NOW,
    countIssues: async () => 0,
    updateDevice: async (_id, patch, where) => {
      log.updates.push({ ...patch, _where: where ?? null });
      return true;
    },
    ownerOf: async () => "u1",
    notify: async (n) => {
      log.notes.push({ kind: n.payload.kind, event: n.payload.event, push: n.push, title: n.text.en.title });
      return true;
    },
    ...over,
  };
  return { d, log };
}
const prev = (over: Record<string, unknown> = {}) => ({ alert_state: "warned" as const, backlog_ops: 143, outage_started_at: new Date(NOW.getTime() - 14 * 3_600_000).toISOString(), review_notified_at: null, sms_sent: 0, ...over });
const dev = { id: "d1", store_id: "s1", name: "Till 2" };

describe("afterHeartbeat", () => {
  it("does nothing while records are still waiting", async () => {
    const { d, log } = syncDeps();
    await afterHeartbeat(d, dev, prev(), 5);
    assert.equal(log.updates.length, 0);
    assert.equal(log.notes.length, 0);
  });

  it("ends the outage when the queue is empty: resets, and says it synced (bell only)", async () => {
    const { d, log } = syncDeps();
    await afterHeartbeat(d, dev, prev(), 0);
    assert.equal(log.updates[0].alert_state, "none");
    assert.equal(log.updates[0].backlog_ops, 0);
    assert.equal(log.notes.length, 1);
    assert.deepEqual([log.notes[0].kind, log.notes[0].event, log.notes[0].push], ["pos_offline", "synced", false]);
    assert.ok(log.notes[0].title.includes("143"));
  });

  it("asks for a review with a push when the outage produced flagged records", async () => {
    const { d, log } = syncDeps({ countIssues: async () => 3 });
    await afterHeartbeat(d, dev, prev(), 0);
    assert.deepEqual([log.notes[0].kind, log.notes[0].push], ["pos_sync_review", true]);
  });

  it("is silent after a short blip with a few late records and no alert", async () => {
    const { d, log } = syncDeps();
    await afterHeartbeat(d, dev, prev({ alert_state: "none", backlog_ops: 4 }), 0);
    assert.equal(log.updates.length, 1);
    assert.equal(log.notes.length, 0);
  });

  it("does not notify twice when a second heartbeat arrives together (the reset is conditional)", async () => {
    const { d, log } = syncDeps({ updateDevice: async () => false });
    await afterHeartbeat(d, dev, prev(), 0);
    assert.equal(log.notes.length, 0);
  });
});

describe("afterPush", () => {
  const ops = [{ op_id: "a", occurred_at: new Date(NOW.getTime() - 5 * 3_600_000).toISOString() }, { op_id: "b", occurred_at: new Date(NOW.getTime() - 4 * 3_600_000).toISOString() }];
  const results = [{ op_id: "a", status: "applied", duplicate: false }, { op_id: "b", status: "review", duplicate: false }];

  it("counts a late batch as backlog and starts the outage record, without notifying yet", async () => {
    const { d, log } = syncDeps();
    await afterPush(d, dev, prev({ alert_state: "none", backlog_ops: 0, outage_started_at: null }), ops, results, new Date(NOW.getTime() - 1000));
    assert.equal(log.updates[0].backlog_ops, 2);
    assert.ok(log.updates[0].outage_started_at);
    assert.equal(log.notes.length, 0);
  });

  it("a live sale that was flagged raises a review notification, at most once an hour", async () => {
    const live = [{ op_id: "a", occurred_at: new Date(NOW.getTime() - 2000).toISOString() }];
    const liveRes = [{ op_id: "a", status: "review", duplicate: false }];
    const first = syncDeps({ countIssues: async () => 1 });
    await afterPush(first.d, dev, prev({ alert_state: "none", backlog_ops: 0, outage_started_at: null }), live, liveRes, new Date(NOW.getTime() - 1000));
    assert.equal(first.log.notes.length, 1);
    assert.equal(first.log.notes[0].kind, "pos_sync_review");

    const again = syncDeps({ countIssues: async () => 1 });
    await afterPush(again.d, dev, prev({ alert_state: "none", backlog_ops: 0, outage_started_at: null, review_notified_at: new Date(NOW.getTime() - 10 * 60_000).toISOString() }), live, liveRes, new Date(NOW.getTime() - 1000));
    assert.equal(again.log.notes.length, 0);
  });
});

describe("automatic check", () => {
  it("is due once the interval has passed, not before", async () => {
    const { autoCheckDue, AUTO_CHECK_EVERY_MS } = await import("./pos-offline-notify");
    assert.equal(autoCheckDue(0, Date.now()), true);
    assert.equal(autoCheckDue(1_000_000, 1_000_000 + AUTO_CHECK_EVERY_MS - 1), false);
    assert.equal(autoCheckDue(1_000_000, 1_000_000 + AUTO_CHECK_EVERY_MS), true);
  });
  it("after the dedicated route ran, the automatic run waits a full interval", async () => {
    const { maybeRunOfflineCheck, noteOfflineCheckRan, AUTO_CHECK_EVERY_MS } = await import("./pos-offline-notify");
    const t = Date.now() + 10 * AUTO_CHECK_EVERY_MS;
    noteOfflineCheckRan(t);
    assert.equal(maybeRunOfflineCheck(t + 60_000), false);
  });
});
