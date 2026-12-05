import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  splitStage4,
  checkPatch,
  isIgnored,
  countBacklog,
  decideOfflineAlert,
  heartbeatPatch,
  nextQuietOpenMin,
  offlineText,
  outageIsOver,
  reviewDue,
  reviewText,
  syncedNote,
  syncedText,
  type AlertDevice,
  type PrevDevice,
} from "./pos-offline-alerts";
import { SMS_MAX_CHARS, smsSegments, smsText } from "./sms-text";

const LIMITS = { warn_h: 12, block_h: 72 };
const T0 = Date.parse("2026-12-08T08:00:00.000Z");
const at = (hoursAfter: number) => new Date(T0 + hoursAfter * 3_600_000);
const iso = (d: Date) => d.toISOString();

/** A till last heard from at T0, never alerted, with records waiting. */
const device = (over: Partial<AlertDevice> = {}): AlertDevice => ({
  last_seen_at: iso(at(0)),
  closed_cleanly: false,
  pending_count: 3,
  alert_state: "none",
  quiet_open_min: 0,
  last_check_at: null,
  sms_sent: 0,
  retired_at: null,
  ...over,
});

/** Walks the cron: one tick every 15 minutes from `fromH` to `toH`, feeding each result back in. Returns the levels fired, in order. */
function walk(d0: AlertDevice, fromH: number, toH: number, open: (h: number) => boolean | null = () => true) {
  let d = d0;
  const fired: { level: string; h: number; sms: boolean }[] = [];
  for (let h = fromH; h <= toH + 1e-9; h += 0.25) {
    const dec = decideOfflineAlert(d, at(h), LIMITS, open(h));
    d = {
      ...d,
      quiet_open_min: dec.quiet_open_min,
      last_check_at: iso(at(h)),
      ...(dec.fire ? { alert_state: dec.fire, sms_sent: d.sms_sent + (dec.sms ? 1 : 0) } : {}),
    };
    if (dec.fire) fired.push({ level: dec.fire, h, sms: dec.sms });
  }
  return fired;
}

describe("decideOfflineAlert", () => {
  it("does nothing for a till that was heard from a moment ago", () => {
    const d = decideOfflineAlert(device(), new Date(T0 + 5 * 60_000), LIMITS, true);
    assert.equal(d.fire, null);
    assert.equal(d.quiet_open_min, 0);
  });

  it("does nothing for a till that closed cleanly with nothing waiting, however long it has been", () => {
    const d = decideOfflineAlert(device({ closed_cleanly: true, pending_count: 0 }), at(100), LIMITS, true);
    assert.equal(d.fire, null);
  });

  it("a till that closed with records waiting is still presumed offline", () => {
    const fired = walk(device({ closed_cleanly: false, pending_count: 40 }), 0.25, 13);
    assert.deepEqual(fired.map((f) => f.level), ["warned"]);
  });

  it("fires the 12 h warning once, about 12 h after the last contact, with no SMS", () => {
    const fired = walk(device(), 0.25, 30);
    assert.equal(fired.length, 1);
    assert.equal(fired[0].level, "warned");
    assert.equal(fired[0].sms, false);
    assert.ok(fired[0].h >= 12 && fired[0].h <= 12.5, `fired at ${fired[0].h} h`);
  });

  it("goes warned → last_warning (SMS) → blocked (SMS), each once, over a 3-day outage", () => {
    const fired = walk(device(), 0.25, 80);
    assert.deepEqual(fired.map((f) => [f.level, f.sms]), [["warned", false], ["last_warning", true], ["blocked", true]]);
    assert.ok(fired[1].h >= 60 && fired[1].h < 61, `last_warning at ${fired[1].h}`);
    assert.ok(fired[2].h >= 72 && fired[2].h < 73, `blocked at ${fired[2].h}`);
  });

  it("never sends a third SMS in one outage", () => {
    const d = decideOfflineAlert(device({ alert_state: "last_warning", sms_sent: 2, quiet_open_min: 4000, last_check_at: iso(at(72.5)) }), at(73), LIMITS, true);
    assert.equal(d.fire, "blocked");
    assert.equal(d.sms, false);
  });

  it("announces nothing while the store is closed, and only the highest level when it opens", () => {
    // Last contact Friday evening; closed all weekend; opens at hour 100.
    const closedUntil = (h: number) => h >= 100;
    const fired = walk(device(), 0.25, 104, closedUntil);
    assert.deepEqual(fired.map((f) => f.level), ["blocked"]);
    assert.ok(fired[0].h >= 102 && fired[0].h <= 102.5, `needs 2 h of open-time silence, fired at ${fired[0].h}`);
  });

  it("a shop closed overnight does not get 'offline for 12 h' every morning", () => {
    // PC switched off at 20:00 with nothing waiting and no beacon; shop open 08:00-20:00 (hour 12 = 08:00 next day).
    const d0 = device({ last_seen_at: iso(at(0)), pending_count: 0, closed_cleanly: false });
    const open = (h: number) => h >= 12; // the store is closed for the first 12 h
    const fired = walk(d0, 0.25, 13, open);
    assert.deepEqual(fired, []);
  });

  it("a till with nothing waiting needs 24 h of open-time silence for the first level", () => {
    const fired = walk(device({ pending_count: 0 }), 0.25, 26);
    assert.equal(fired.length, 1);
    assert.ok(fired[0].h >= 24 && fired[0].h <= 24.5, `fired at ${fired[0].h}`);
  });

  it("does not move a till that is already at a higher level back down", () => {
    const d = decideOfflineAlert(device({ alert_state: "blocked", quiet_open_min: 900, last_check_at: iso(at(14.75)) }), at(15), LIMITS, true);
    assert.equal(d.fire, null);
  });

  it("a retired till is never alerted about and its outage is closed", () => {
    const d = decideOfflineAlert(device({ retired_at: iso(at(1)), alert_state: "warned" }), at(100), LIMITS, true);
    assert.equal(d.fire, null);
    assert.equal(d.reset, true);
  });

  it("an unknown opening state (lookup failed) counts as open, so a real outage is not missed", () => {
    const fired = walk(device(), 0.25, 14, () => null);
    assert.deepEqual(fired.map((f) => f.level), ["warned"]);
  });

  it("uses custom limits", () => {
    const d = decideOfflineAlert(device({ quiet_open_min: 130, last_check_at: iso(at(7.75)) }), at(8), { warn_h: 4, block_h: 8 }, true);
    // lastH = max(4, 8 - 12) = 4: past the warn point the last warning comes first only after 2 h open-time silence; 8 h >= block
    assert.equal(d.fire, "blocked");
  });
});

describe("nextQuietOpenMin", () => {
  it("adds the time since the last tick while the store is open, at most 30 minutes per tick", () => {
    const d = device({ quiet_open_min: 100, last_check_at: iso(at(1)) });
    assert.equal(nextQuietOpenMin(d, at(1.25), true), 115);
    assert.equal(nextQuietOpenMin(d, at(10), true), 130);
  });
  it("adds nothing while the store is closed", () => {
    assert.equal(nextQuietOpenMin(device({ quiet_open_min: 100, last_check_at: iso(at(1)) }), at(1.25), false), 100);
  });
  it("starts counting at the last contact, not before it", () => {
    assert.equal(nextQuietOpenMin(device({ last_seen_at: iso(at(5)), last_check_at: iso(at(1)) }), at(5.25), true), 15);
  });
});

describe("heartbeat / push plans", () => {
  const now = at(1);
  it("a heartbeat marks the till seen and resets the quiet counter", () => {
    const p = heartbeatPatch({ pending: 4, oldest_pending_at: iso(at(0)), lang: "ar", app_version: "1.2" }, now);
    assert.equal(p.quiet_open_min, 0);
    assert.equal(p.closed_cleanly, false);
    assert.equal(p.lang, "ar");
    assert.equal(p.app_version, "1.2");
  });
  it("closed_cleanly needs the closing flag AND an empty queue", () => {
    assert.equal(heartbeatPatch({ pending: 0, closing: true }, now).closed_cleanly, true);
    assert.equal(heartbeatPatch({ pending: 2, closing: true }, now).closed_cleanly, false);
    assert.equal(heartbeatPatch({ pending: 0 }, now).closed_cleanly, false);
  });
  it("ignores a language it does not send texts in", () => {
    assert.equal("lang" in heartbeatPatch({ pending: 0, lang: "ch" }, now), false);
  });

  const prev = (over: Partial<PrevDevice> = {}): PrevDevice => ({ alert_state: "none", backlog_ops: 0, outage_started_at: null, review_notified_at: null, sms_sent: 0, ...over });
  it("an outage is over when the queue is empty after an alert or a backlog, not before", () => {
    assert.equal(outageIsOver(prev({ alert_state: "warned" }), 0), true);
    assert.equal(outageIsOver(prev({ backlog_ops: 30 }), 0), true);
    assert.equal(outageIsOver(prev({ alert_state: "warned" }), 5), false);
    assert.equal(outageIsOver(prev(), 0), false);
  });
  it("counts only late, new, settled operations as backlog", () => {
    const now2 = at(5);
    const ops = [
      { op_id: "a", occurred_at: iso(at(1)) }, // old
      { op_id: "b", occurred_at: iso(new Date(now2.getTime() - 60_000)) }, // a minute ago: live
      { op_id: "c", occurred_at: iso(at(2)) }, // old but already known
      { op_id: "d", occurred_at: iso(at(3)) }, // old but retry
      { op_id: "e", occurred_at: iso(at(4)) }, // old
    ];
    const results = [
      { op_id: "a", status: "applied", duplicate: false },
      { op_id: "b", status: "applied", duplicate: false },
      { op_id: "c", status: "applied", duplicate: true },
      { op_id: "d", status: "retry", duplicate: false },
      { op_id: "e", status: "review", duplicate: false },
    ];
    assert.equal(countBacklog(ops, results, now2), 2);
  });
  it("decides what to say when the outage ends", () => {
    assert.deepEqual(syncedNote(prev({ alert_state: "blocked", backlog_ops: 140 }), 3), { kind: "pos_sync_review", push: true });
    assert.deepEqual(syncedNote(prev({ alert_state: "warned", backlog_ops: 140 }), 0), { kind: "pos_offline", push: false });
    assert.deepEqual(syncedNote(prev({ backlog_ops: 25 }), 0), { kind: "pos_offline", push: false });
    assert.equal(syncedNote(prev({ backlog_ops: 24 }), 0), null);
  });
  it("sends a review notification at most once an hour", () => {
    assert.equal(reviewDue(null, now), true);
    assert.equal(reviewDue(iso(new Date(now.getTime() - 30 * 60_000)), now), false);
    assert.equal(reviewDue(iso(new Date(now.getTime() - 61 * 60_000)), now), true);
  });
});

describe("texts", () => {
  const ctx = { till: "Till 2", hours: 13, waiting: 212, blockInH: 59, blockH: 72 };
  it("is written in all three languages, and says what is at risk", () => {
    for (const level of ["warned", "last_warning", "blocked"] as const) {
      const t = offlineText(level, ctx);
      for (const c of [t.en, t.fr, t.ar]) {
        assert.ok(c.title.includes("Till 2"), `${level} title`);
        assert.ok(c.description.includes("212"), `${level} waiting count`);
      }
      assert.notEqual(t.en.title, t.fr.title);
      assert.notEqual(t.en.title, t.ar.title);
    }
  });
  it("leaves out the records sentence when nothing was waiting", () => {
    const t = offlineText("warned", { ...ctx, waiting: 0 });
    assert.ok(!t.en.description.includes("0 record"));
  });
  it("the last warning says how long is left", () => {
    assert.ok(offlineText("last_warning", { ...ctx, blockInH: 11 }).en.title.includes("11 h"));
  });
  it("the SMS is plain: which till of which store, for how long, connect it to the internet", () => {
    for (const level of ["last_warning", "blocked"] as const) {
      for (const lang of ["en", "fr", "ar"] as const) {
        const sms = smsText(offlineText(level, { ...ctx, hours: 61, blockInH: 11, store: "Sinta" }).sms, lang);
        assert.ok(sms.startsWith("Blink: "));
        assert.ok(!sms.includes("Till 2"), `${level} ${lang} names the till`);
        for (const part of ["Sinta", "61"]) assert.ok(sms.includes(part), `${level} ${lang} misses ${part}`);
        if (level === "last_warning") assert.ok(sms.includes("11"), `${lang} says how long is left`);
        assert.ok(sms.length < SMS_MAX_CHARS, `${level} ${lang} sms is ${sms.length} chars`);
        assert.ok(!/POS|sync|rescue|secours|till|caisse|المزامنة|ملف|صندوق|جهاز/i.test(sms), `${level} ${lang} uses a technical word`);
        assert.ok(smsSegments(sms) <= 3, `${level} ${lang} sms takes ${smsSegments(sms)} parts`);
      }
    }
  });
  it("the SMS still reads well with no store name and nothing waiting", () => {
    const sms = smsText(offlineText("last_warning", { ...ctx, waiting: 0 }).sms, "ar");
    assert.ok(!sms.includes("«»") && !sms.includes("\n\n") && !sms.includes(": 0."));
  });
  it("the French count agrees in number", () => {
    assert.ok(offlineText("warned", { ...ctx, waiting: 1 }).fr.description.includes("1 enregistrement est enregistré uniquement"));
    assert.ok(offlineText("warned", ctx).fr.description.includes("212 enregistrements sont enregistrés uniquement"));
  });
  it("synced and review notes name the till and the numbers", () => {
    assert.ok(syncedText({ till: "Till 2", count: 143 }).en.title.includes("143"));
    const r = reviewText({ till: "Till 2", count: 3, synced: 143 });
    assert.ok(r.fr.description.includes("3") && r.ar.description.includes("143"));
  });
});

describe("isIgnored / checkPatch", () => {
  const L = { warn_h: 12, block_h: 72 };
  const now = new Date("2026-12-10T10:00:00.000Z");
  const ago = (h: number) => new Date(now.getTime() - h * 3_600_000).toISOString();
  it("ignores retired tills without an alert, keeps those with one", () => {
    assert.equal(isIgnored({ retired_at: "x", alert_state: "none", last_seen_at: ago(1) }, now, L), true);
    assert.equal(isIgnored({ retired_at: "x", alert_state: "warned", last_seen_at: ago(1000) }, now, L), false);
  });
  it("ignores a till silent for more than 14 days past the block level", () => {
    assert.equal(isIgnored({ retired_at: null, alert_state: "blocked", last_seen_at: ago(72 + 14 * 24 + 1) }, now, L), true);
    assert.equal(isIgnored({ retired_at: null, alert_state: "blocked", last_seen_at: ago(72 + 14 * 24 - 1) }, now, L), false);
  });
  const row = { quiet_open_min: 10, alert_state: "none" as const, sms_sent: 0, outage_started_at: null, last_seen_at: ago(13) };
  it("no patch when nothing differs; a patch with only the changed columns otherwise", () => {
    assert.equal(checkPatch(row, { quiet_open_min: 10, fire: null, sms: false, reset: false }, false, now), null);
    assert.deepEqual(checkPatch(row, { quiet_open_min: 25, fire: null, sms: false, reset: false }, false, now), { quiet_open_min: 25, last_check_at: now.toISOString() });
    const f = checkPatch(row, { quiet_open_min: 10, fire: "warned", sms: false, reset: false }, true, now)!;
    assert.equal(f.alert_state, "warned");
    assert.equal(f.outage_started_at, row.last_seen_at);
  });
  it("a reset clears the outage columns", () => {
    const p = checkPatch({ ...row, alert_state: "warned", quiet_open_min: 0 }, { quiet_open_min: 0, fire: null, sms: false, reset: true }, false, now)!;
    assert.equal(p.alert_state, "none");
    assert.equal(p.backlog_ops, 0);
  });
});

describe("splitStage4", () => {
  it("keeps contact columns apart from the alert columns", () => {
    const { core, stage4 } = splitStage4({ last_seen_at: "t", pending_count: 1, closed_cleanly: false, quiet_open_min: 0, lang: "fr", app_version: "1" });
    assert.deepEqual(Object.keys(core).sort(), ["app_version", "closed_cleanly", "last_seen_at", "pending_count"]);
    assert.deepEqual(Object.keys(stage4).sort(), ["lang", "quiet_open_min"]);
  });
});
