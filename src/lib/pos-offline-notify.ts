// Blink POS offline — raising the alerts (spec §9). Thin I/O around pos-offline-alerts.ts:
//   runOfflineCheck   the 15-minute cron
//   afterHeartbeat / afterPush   the end of an outage, and "records need review" (Task 4)
// Notifications go through the merchant feed (`payload.kind`), so the Blink app needs no change.
import { env } from "../config/env";
import {
  checkPatch,
  countBacklog,
  decideOfflineAlert,
  isIgnored,
  ABANDONED_AFTER_LAST_LEVEL_H,
  MAX_CHECKED_PER_RUN,
  isAlertLevel,
  offlineText,
  OFFLINE_SMS_LANG,
  plainSms,
  OUTAGE_RESET,
  outageIsOver,
  reviewDue,
  reviewText,
  syncedNote,
  syncedText,
  type PrevDevice,
  type AlertDevice,
  type AlertLevel,
  type AlertText,
  type FiredLevel,
} from "./pos-offline-alerts";
import { OFFLINE_LIMIT_BOUNDS, offlineLimits, storeOfflineLimits, type OfflineLimits } from "./pos-sync";
import { createNotification } from "./notifications";
import { isSmsAvailable, sendSmsTo } from "./sms-gate";
import { phonesFor } from "./notification-sms";
import { storeOpenState } from "./store-categories";
import { supabaseAdmin } from "./supabase";

export interface Candidate extends AlertDevice {
  id: string;
  store_id: string;
  name: string;
  lang: string;
  outage_started_at: string | null;
  store: { owner_id: string | null; name: string; hours: unknown; is_open: boolean | null; manual_override: boolean | null; pos_settings?: unknown } | null;
}

export interface OutNotification {
  userId: string;
  storeId: string;
  push: boolean;
  text: AlertText;
  payload: { kind: "pos_offline" | "pos_sync_review"; event: string; device_id: string; [k: string]: unknown };
}

/** Everything the check touches outside the rules; tests pass fakes. */
export interface AlertDeps {
  now(): Date;
  limits: OfflineLimits;
  /** At most `limit` tills, the one with the oldest check first; `skipped` = how many more matched. */
  loadCandidates(cutoffIso: string, limit: number): Promise<{ rows: Candidate[]; skipped: number }>;
  /** Conditional update: only if the row still has `row.alert_state` and `row.last_check_at`. False = someone else got there first. */
  claim(row: Candidate, patch: Record<string, unknown>): Promise<boolean>;
  /** Saves the notification (and the push when `push`). False = it could not be saved. */
  notify(n: OutNotification): Promise<boolean>;
  /** Queues one SMS. False = not sent (gateway off, no phone, refused). */
  sendSms(userId: string, text: string): Promise<boolean>;
}

const openNow = (c: Candidate, now: Date): boolean | null => {
  if (!c.store) return null;
  try {
    return storeOpenState({ hours: c.store.hours, is_open: c.store.is_open ?? true, manual_override: c.store.manual_override ?? false }, now).is_open;
  } catch {
    return null;
  }
};

export async function runOfflineCheck(deps: AlertDeps): Promise<{ checked: number; skipped: number; fired: { device_id: string; level: FiredLevel }[] }> {
  const now = deps.now();
  const loaded = await deps.loadCandidates(new Date(now.getTime() - 20 * 60_000).toISOString(), MAX_CHECKED_PER_RUN);
  // Each till is judged with its own store's limits; a store without its own pair uses deps.limits.
  const limitsOf = (r: Candidate): OfflineLimits => (r.store ? storeOfflineLimits(r.store.pos_settings, { POS_OFFLINE_WARN_H: deps.limits.warn_h, POS_OFFLINE_BLOCK_H: deps.limits.block_h }) : deps.limits);
  const rows = loaded.rows.filter((r) => !isIgnored(r, now, limitsOf(r)));
  const fired: { device_id: string; level: FiredLevel }[] = [];

  for (const row of rows) {
    const limits = limitsOf(row);
    const dec = decideOfflineAlert(row, now, limits, openNow(row, now));
    const owner = row.store?.owner_id ?? null;
    const announce = dec.fire !== null && owner !== null;
    const patch = checkPatch(row, dec, announce, now);
    // Nothing differs from what is stored: no write.
    if (!patch) continue;
    // Claim first: two overlapping cron runs must not both send.
    if (!(await deps.claim(row, patch))) continue;
    if (!announce || !dec.fire || !owner) continue;

    const level = dec.fire;
    const text = offlineText(level, {
      till: row.name,
      hours: Math.floor(dec.silent_h),
      waiting: row.pending_count,
      blockInH: Math.max(0, Math.ceil(limits.block_h - dec.silent_h)),
      blockH: limits.block_h,
      store: row.store?.name ?? null,
    });
    const saved = await deps.notify({ userId: owner, storeId: row.store_id, push: true, text, payload: { kind: "pos_offline", event: level, device_id: row.id, till: row.name } });
    if (!saved) {
      // Nothing reached the owner: undo the claim so the next tick tries again.
      await deps.claim({ ...row, alert_state: level, last_check_at: now.toISOString() }, { alert_state: row.alert_state, sms_sent: row.sms_sent, outage_started_at: row.outage_started_at });
      continue;
    }
    if (dec.sms) await deps.sendSms(owner, plainSms(text.sms, OFFLINE_SMS_LANG)).catch((e) => console.error("[pos offline sms]", e));
    fired.push({ device_id: row.id, level });
  }
  return { checked: rows.length, skipped: loaded.skipped, fired };
}

// ─── Live dependencies ──────────────────────────────────────────────

const CANDIDATE_COLS =
  "id, store_id, name, lang, last_seen_at, closed_cleanly, pending_count, alert_state, quiet_open_min, last_check_at, sms_sent, outage_started_at, retired_at, store:stores(owner_id, name, hours, is_open, manual_override, pos_settings)";

export async function notifyOwner(n: OutNotification): Promise<boolean> {
  const row = await createNotification({
    userId: n.userId,
    role: "merchant",
    type: "alert",
    title: n.text.en.title,
    description: n.text.en.description,
    contentEng: n.text.en,
    contentFr: n.text.fr,
    contentAr: n.text.ar,
    payload: { ...n.payload, store_id: n.storeId },
    push: n.push,
  }).catch((e) => {
    console.error("[pos offline notify]", e instanceof Error ? e.message : e);
    return null;
  });
  return row !== null;
}

/** Text one user. Never throws; false when nothing was queued. */
export async function smsOwner(userId: string, text: string): Promise<boolean> {
  try {
    if (!(await isSmsAvailable())) return false;
    const { phones } = await phonesFor([userId]);
    if (!phones.length) return false;
    await sendSmsTo(phones, text);
    return true;
  } catch (e) {
    console.error("[pos offline sms]", e instanceof Error ? e.message : e);
    return false;
  }
}

export function liveAlertDeps(): AlertDeps {
  return {
    now: () => new Date(),
    limits: offlineLimits(env),
    async loadCandidates(cutoffIso, limit) {
      // Went quiet without a clean close, OR carries an outage that must be reset. Retired tills only while they still
      // carry an alert; tills abandoned for 14 days past the last level are left out. Oldest check first.
      // PostgREST answers at most 1000 rows, so read in pages (stable order) until `limit` or a short page.
      const stale = new Date(Date.now() - (OFFLINE_LIMIT_BOUNDS.block_max + ABANDONED_AFTER_LAST_LEVEL_H) * 3_600_000).toISOString();
      const filter =
        `and(retired_at.is.null,last_seen_at.gt.${stale},last_seen_at.lt.${cutoffIso},closed_cleanly.eq.false),` +
        `and(retired_at.is.null,last_seen_at.gt.${stale},alert_state.neq.none),` +
        `and(retired_at.not.is.null,alert_state.neq.none)`;
      const PAGE = 1000;
      const out: Candidate[] = [];
      let total = 0;
      for (let from = 0; out.length < limit; from += PAGE) {
        const to = Math.min(from + PAGE, limit) - 1;
        const { data, error, count } = await supabaseAdmin
          .from("pos_devices")
          .select(CANDIDATE_COLS, { count: "exact" })
          .or(filter)
          .order("last_check_at", { ascending: true, nullsFirst: true })
          .order("id")
          .range(from, to);
        if (error) throw new Error(error.message);
        total = count ?? total;
        const rows = (data ?? []) as any[];
        for (const r of rows) {
          out.push({ ...r, alert_state: isAlertLevel(r.alert_state) ? (r.alert_state as AlertLevel) : "none", store: Array.isArray(r.store) ? (r.store[0] ?? null) : r.store } as Candidate);
        }
        if (rows.length < to - from + 1) break;
      }
      return { rows: out, skipped: Math.max(0, total - out.length) };
    },
    async claim(row, patch) {
      let q = supabaseAdmin.from("pos_devices").update(patch).eq("id", row.id).eq("alert_state", row.alert_state);
      q = row.last_check_at ? q.eq("last_check_at", row.last_check_at) : q.is("last_check_at", null);
      const { data, error } = await q.select("id");
      if (error) {
        console.error("[pos offline] claim", error.message);
        return false;
      }
      return (data?.length ?? 0) > 0;
    },
    notify: notifyOwner,
    sendSms: smsOwner,
  };
}

// ─── Heartbeat and push hooks ───────────────────────────────────────

export interface SyncDeps {
  now(): Date;
  /** Open flagged operations (review / rejected) of this till created at or after `sinceIso`. */
  countIssues(deviceId: string, sinceIso: string): Promise<number>;
  /** `where` = columns that must still have these values (a conditional update). False = no row matched or it failed. */
  updateDevice(deviceId: string, patch: Record<string, unknown>, where?: Record<string, unknown>): Promise<boolean>;
  ownerOf(storeId: string): Promise<string | null>;
  notify(n: OutNotification): Promise<boolean>;
}

interface DeviceRef {
  id: string;
  store_id: string;
  name: string;
}

/**
 * Called after a heartbeat was stored. `prev` is the row BEFORE it. When the queue is empty after an alert
 * or a late backlog the outage is over: reset the outage columns (conditionally, so two heartbeats cannot both
 * announce), then say what happened. Never throws.
 */
export async function afterHeartbeat(deps: SyncDeps, device: DeviceRef, prev: PrevDevice, pendingNow: number): Promise<void> {
  try {
    if (!outageIsOver(prev, pendingNow)) return;
    const won = await deps.updateDevice(device.id, { ...OUTAGE_RESET }, { alert_state: prev.alert_state, backlog_ops: prev.backlog_ops });
    if (!won) return;
    const since = prev.outage_started_at ?? new Date(deps.now().getTime() - 24 * 3_600_000).toISOString();
    const issues = await deps.countIssues(device.id, since);
    const note = syncedNote(prev, issues);
    if (!note) return;
    const owner = await deps.ownerOf(device.store_id);
    if (!owner) return;
    const text = note.kind === "pos_sync_review" ? reviewText({ till: device.name, count: issues, synced: prev.backlog_ops }) : syncedText({ till: device.name, count: prev.backlog_ops });
    await deps.notify({ userId: owner, storeId: device.store_id, push: note.push, text, payload: { kind: note.kind, event: note.kind === "pos_offline" ? "synced" : "review", device_id: device.id, till: device.name, records: prev.backlog_ops, review: issues } });
  } catch (e) {
    console.error("[pos offline] after heartbeat", e instanceof Error ? e.message : e);
  }
}

/**
 * Called after a push was applied. A late batch is counted as backlog (the notification waits for the end of
 * the outage). A live batch that produced flagged records notifies the owner, at most once an hour. Never throws.
 */
export async function afterPush(
  deps: SyncDeps,
  device: DeviceRef,
  prev: PrevDevice,
  ops: { op_id: string; occurred_at: string }[],
  results: { op_id: string; status: string; duplicate: boolean }[],
  pushStartedAt: Date
): Promise<void> {
  try {
    const now = deps.now();
    const backlog = countBacklog(ops, results, now);
    if (backlog > 0) {
      await deps.updateDevice(device.id, { backlog_ops: prev.backlog_ops + backlog, outage_started_at: prev.outage_started_at ?? pushStartedAt.toISOString() });
      return;
    }
    if (!results.some((r) => !r.duplicate && (r.status === "review" || r.status === "rejected"))) return;
    if (!reviewDue(prev.review_notified_at, now)) return;
    const issues = await deps.countIssues(device.id, pushStartedAt.toISOString());
    if (issues === 0) return;
    const owner = await deps.ownerOf(device.store_id);
    if (!owner) return;
    await deps.updateDevice(device.id, { review_notified_at: now.toISOString() });
    await deps.notify({
      userId: owner,
      storeId: device.store_id,
      push: true,
      text: reviewText({ till: device.name, count: issues, synced: results.length }),
      payload: { kind: "pos_sync_review", event: "review", device_id: device.id, till: device.name, review: issues },
    });
  } catch (e) {
    console.error("[pos offline] after push", e instanceof Error ? e.message : e);
  }
}

export function liveSyncDeps(): SyncDeps {
  return {
    now: () => new Date(),
    async countIssues(deviceId, sinceIso) {
      const { count, error } = await supabaseAdmin
        .from("pos_sync_issues")
        .select("id", { count: "exact", head: true })
        .eq("device_id", deviceId)
        .is("resolved_at", null)
        .in("severity", ["review", "rejected"])
        .gte("created_at", sinceIso);
      if (error) throw new Error(error.message);
      return count ?? 0;
    },
    async updateDevice(deviceId, patch, where) {
      let q = supabaseAdmin.from("pos_devices").update(patch).eq("id", deviceId);
      for (const [k, v] of Object.entries(where ?? {})) q = q.eq(k, v as never);
      const { data, error } = await q.select("id");
      if (error) {
        console.error("[pos offline] update device", error.message);
        return false;
      }
      return (data?.length ?? 0) > 0;
    },
    async ownerOf(storeId) {
      const { data } = await supabaseAdmin.from("stores").select("owner_id").eq("id", storeId).maybeSingle();
      return (data?.owner_id as string | null | undefined) ?? null;
    },
    notify: notifyOwner,
  };
}

/** The outage columns of a till as the hooks need them (before this request changes them). */
export async function loadPrevDevice(deviceId: string): Promise<PrevDevice> {
  const { data } = await supabaseAdmin
    .from("pos_devices")
    .select("alert_state, backlog_ops, outage_started_at, review_notified_at, sms_sent")
    .eq("id", deviceId)
    .maybeSingle();
  return {
    alert_state: isAlertLevel(data?.alert_state) ? (data!.alert_state as AlertLevel) : "none",
    backlog_ops: Number(data?.backlog_ops ?? 0),
    outage_started_at: (data?.outage_started_at as string | null | undefined) ?? null,
    review_notified_at: (data?.review_notified_at as string | null | undefined) ?? null,
    sms_sent: Number(data?.sms_sent ?? 0),
  };
}

/** Flagged records from a rescue upload: tell the owner (same one-an-hour limit as live pushes). Never throws. */
export async function afterRescueReview(deps: SyncDeps, device: DeviceRef, since: Date): Promise<void> {
  try {
    const { data } = await supabaseAdmin.from("pos_devices").select("review_notified_at").eq("id", device.id).maybeSingle();
    const now = deps.now();
    if (!reviewDue((data?.review_notified_at as string | null | undefined) ?? null, now)) return;
    const issues = await deps.countIssues(device.id, since.toISOString());
    const owner = issues > 0 ? await deps.ownerOf(device.store_id) : null;
    if (!owner) return;
    await deps.updateDevice(device.id, { review_notified_at: now.toISOString() });
    await deps.notify({ userId: owner, storeId: device.store_id, push: true, text: reviewText({ till: device.name, count: issues, synced: issues }), payload: { kind: "pos_sync_review", event: "review", device_id: device.id, till: device.name, review: issues } });
  } catch (e) {
    console.error("[pos offline] after rescue", e instanceof Error ? e.message : e);
  }
}

// ─── Running the check without a dedicated cron job ──────────────────
// The check must not depend on one extra scheduled job being set up by hand: it also runs, at most once every
// 15 minutes per server process, whenever any other /cron/* endpoint is called (those are pinged every minute),
// whenever a till sends a heartbeat, and from the in-process scheduler on always-on hosts. Overlapping runs —
// two processes, or this and the dedicated route — are safe: each alert is claimed with a conditional update.

export const AUTO_CHECK_EVERY_MS = 15 * 60_000;
let lastAutoCheckAt = 0;

/** Pure: is a run due? */
export function autoCheckDue(lastAt: number, nowMs: number): boolean {
  return nowMs - lastAt >= AUTO_CHECK_EVERY_MS;
}

/** The dedicated route ran the check: the next automatic run waits a full interval. */
export function noteOfflineCheckRan(nowMs = Date.now()): void {
  lastAutoCheckAt = nowMs;
}

/**
 * Starts the check in the background when one is due. Never throws, never waits. Like the route, it refuses to
 * run without CRON_SECRET (it sends SMS, so the server must be deliberately configured for it).
 */
export function maybeRunOfflineCheck(nowMs = Date.now()): boolean {
  if (!env.CRON_SECRET || !autoCheckDue(lastAutoCheckAt, nowMs)) return false;
  lastAutoCheckAt = nowMs;
  void runOfflineCheck(liveAlertDeps())
    .then((r) => {
      if (r.fired.length) console.log("[pos offline] automatic check fired", JSON.stringify(r.fired));
    })
    .catch((e) => console.error("[pos offline] automatic check", e instanceof Error ? e.message : e));
  return true;
}

/** In-process variant (ENABLE_INPROCESS_CRON hosts only). */
export function startOfflineCheckCron(): void {
  setInterval(() => maybeRunOfflineCheck(), 60_000).unref();
}
