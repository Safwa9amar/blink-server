import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { decideOfflineAlert, isIgnored, type AlertDevice } from "./pos-offline-alerts";
import { runOfflineCheck, type AlertDeps, type Candidate } from "./pos-offline-notify";
import { OFFLINE_LIMIT_BOUNDS, offlineLimitsError, storeOfflineLimits } from "./pos-sync";

const ENV = {};
const DEF = { warn_h: 12, block_h: 72 };

describe("storeOfflineLimits", () => {
  it("uses the store's own valid pair", () => {
    assert.deepEqual(storeOfflineLimits({ offline_warn_h: 2, offline_block_h: 6 }, ENV), { warn_h: 2, block_h: 6 });
    assert.deepEqual(storeOfflineLimits({ offline_warn_h: 1, offline_block_h: 168, address: "x" }, ENV), { warn_h: 1, block_h: 168 });
  });
  it("falls back to the global default when a key is missing", () => {
    assert.deepEqual(storeOfflineLimits({ offline_warn_h: 2 }, ENV), DEF);
    assert.deepEqual(storeOfflineLimits({ offline_block_h: 6 }, ENV), DEF);
    assert.deepEqual(storeOfflineLimits({}, ENV), DEF);
  });
  it("the default honours the env override", () => {
    assert.deepEqual(storeOfflineLimits({}, { POS_OFFLINE_WARN_H: 6, POS_OFFLINE_BLOCK_H: 30 }), { warn_h: 6, block_h: 30 });
  });
  it("rejects warn >= block", () => {
    assert.deepEqual(storeOfflineLimits({ offline_warn_h: 6, offline_block_h: 6 }, ENV), DEF);
    assert.deepEqual(storeOfflineLimits({ offline_warn_h: 9, offline_block_h: 6 }, ENV), DEF);
  });
  it("rejects non-integers", () => {
    assert.deepEqual(storeOfflineLimits({ offline_warn_h: 2.5, offline_block_h: 6 }, ENV), DEF);
    assert.deepEqual(storeOfflineLimits({ offline_warn_h: "2", offline_block_h: "6" }, ENV), DEF);
    assert.deepEqual(storeOfflineLimits({ offline_warn_h: NaN, offline_block_h: Infinity }, ENV), DEF);
  });
  it("rejects out-of-bounds values", () => {
    assert.deepEqual(storeOfflineLimits({ offline_warn_h: 0, offline_block_h: 6 }, ENV), DEF);
    assert.deepEqual(storeOfflineLimits({ offline_warn_h: 2, offline_block_h: 169 }, ENV), DEF);
    assert.deepEqual(storeOfflineLimits({ offline_warn_h: 168, offline_block_h: 168 }, ENV), DEF);
    assert.deepEqual(storeOfflineLimits({ offline_warn_h: -3, offline_block_h: 6 }, ENV), DEF);
  });
  it("never throws on junk", () => {
    for (const junk of [null, undefined, 5, "x", [], [1, 2], true, () => 1]) assert.deepEqual(storeOfflineLimits(junk, ENV), DEF);
  });
});

describe("offlineLimitsError", () => {
  it("accepts the bounds and nothing beyond", () => {
    assert.equal(offlineLimitsError(1, 2), null);
    assert.equal(offlineLimitsError(167, 168), null);
    assert.ok(offlineLimitsError(0, 2));
    assert.ok(offlineLimitsError(1, 169));
    assert.ok(offlineLimitsError(5, 5));
    assert.ok(offlineLimitsError(1.5, 4));
    assert.ok(offlineLimitsError("1", 4));
    assert.deepEqual(OFFLINE_LIMIT_BOUNDS, { warn_min: 1, block_max: 168 });
  });
});

const T0 = Date.parse("2026-12-08T08:00:00.000Z");
const at = (h: number) => new Date(T0 + h * 3_600_000);
const dev = (): AlertDevice => ({ last_seen_at: at(0).toISOString(), closed_cleanly: false, pending_count: 3, alert_state: "none", quiet_open_min: 0, last_check_at: null, sms_sent: 0, retired_at: null });

function walk(limits: { warn_h: number; block_h: number }, toH: number) {
  let d = dev();
  const fired: { level: string; h: number }[] = [];
  for (let h = 0.25; h <= toH; h += 0.25) {
    const dec = decideOfflineAlert(d, at(h), limits, true);
    d = { ...d, quiet_open_min: dec.quiet_open_min, last_check_at: at(h).toISOString(), ...(dec.fire ? { alert_state: dec.fire } : {}) };
    if (dec.fire) fired.push({ level: dec.fire, h });
  }
  return fired;
}

describe("decideOfflineAlert with store limits", () => {
  it("warn 2 / block 6: escalates in order, blocks at 6 h", () => {
    const f = walk({ warn_h: 2, block_h: 6 }, 7);
    assert.deepEqual(f.map((x) => x.level).filter((l, i, a) => a.indexOf(l) === i), ["warned", "last_warning", "blocked"]);
    assert.ok(f[0].h >= 2 && f[0].h <= 2.5);
    assert.equal(f[f.length - 1].level, "blocked");
    assert.ok(f[f.length - 1].h >= 6 && f[f.length - 1].h <= 6.25);
  });
  it("warn 48 / block 168: warns at 48 h, last warning at 156 h, blocks at 168 h", () => {
    const f = walk({ warn_h: 48, block_h: 168 }, 169);
    assert.deepEqual(f.map((x) => x.level), ["warned", "last_warning", "blocked"]);
    assert.ok(f[0].h >= 48 && f[0].h < 49);
    assert.ok(f[1].h >= 156 && f[1].h < 157);
    assert.ok(f[2].h >= 168 && f[2].h < 169);
  });
  it("isIgnored uses the store's block hours", () => {
    const d = { ...dev(), last_seen_at: at(0).toISOString() };
    const t = at(168 + 14 * 24 - 1);
    assert.equal(isIgnored(d, t, { warn_h: 48, block_h: 168 }), false);
    assert.equal(isIgnored(d, t, { warn_h: 2, block_h: 6 }), true);
  });
});

describe("runOfflineCheck with per-store limits", () => {
  const NOW = new Date("2026-12-10T10:00:00.000Z");
  const cand = (id: string, settings: unknown): Candidate => ({
    id,
    store_id: "s-" + id,
    name: "Till " + id,
    lang: "en",
    last_seen_at: new Date(NOW.getTime() - 7 * 3_600_000).toISOString(),
    closed_cleanly: false,
    pending_count: 5,
    alert_state: "none",
    quiet_open_min: 8 * 60,
    last_check_at: new Date(NOW.getTime() - 15 * 60_000).toISOString(),
    sms_sent: 0,
    outage_started_at: null,
    retired_at: null,
    store: { owner_id: "u-" + id, name: "Shop " + id, hours: null, is_open: true, manual_override: false, pos_settings: settings },
  });

  it("the same silence fires differently per store", async () => {
    const rows = [cand("a", { offline_warn_h: 2, offline_block_h: 6 }), cand("b", { offline_warn_h: 48, offline_block_h: 168 }), cand("c", {})];
    const notes: { id: string; event: string; desc: string }[] = [];
    const d: AlertDeps = {
      now: () => NOW,
      limits: DEF,
      loadCandidates: async () => ({ rows, skipped: 0 }),
      claim: async () => true,
      notify: async (n) => {
        notes.push({ id: String(n.payload.device_id), event: n.payload.event, desc: n.text.en.description });
        return true;
      },
      sendSms: async () => true,
    };
    const r = await runOfflineCheck(d);
    // 7 h silent: store a (block 6 h) is blocked; store b (warn 48 h) and the default store c (warn 12 h) stay quiet.
    assert.deepEqual(r.fired, [{ device_id: "a", level: "blocked" }]);
    assert.equal(notes.length, 1);
  });
});
