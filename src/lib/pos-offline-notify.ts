// Blink POS offline — raising the alerts (spec §9). Thin I/O around pos-offline-alerts.ts:
//   runOfflineCheck   the 15-minute cron
//   afterHeartbeat / afterPush   the end of an outage, and "records need review" (Task 4)
// Notifications go through the merchant feed (`payload.kind`), so the Blink app needs no change.
import { env } from "../config/env";
import {
  decideOfflineAlert,
  isAlertLevel,
  offlineText,
  OUTAGE_RESET,
  type AlertDevice,
  type AlertLevel,
  type AlertText,
  type FiredLevel,
} from "./pos-offline-alerts";
import { offlineLimits, type OfflineLimits } from "./pos-sync";
import { createNotification } from "./notifications";
import { isSmsAvailable, sendSmsTo } from "./sms-gate";
import { phonesFor } from "./notification-sms";
import { isSmsLang, smsText } from "./sms-text";
import { storeOpenState } from "./store-categories";
import { supabaseAdmin } from "./supabase";

export interface Candidate extends AlertDevice {
  id: string;
  store_id: string;
  name: string;
  lang: string;
  outage_started_at: string | null;
  store: { owner_id: string | null; name: string; hours: unknown; is_open: boolean | null; manual_override: boolean | null } | null;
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
  loadCandidates(cutoffIso: string): Promise<Candidate[]>;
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

export async function runOfflineCheck(deps: AlertDeps): Promise<{ checked: number; fired: { device_id: string; level: FiredLevel }[] }> {
  const now = deps.now();
  const rows = await deps.loadCandidates(new Date(now.getTime() - 20 * 60_000).toISOString());
  const fired: { device_id: string; level: FiredLevel }[] = [];

  for (const row of rows) {
    const dec = decideOfflineAlert(row, now, deps.limits, openNow(row, now));
    const owner = row.store?.owner_id ?? null;
    const announce = dec.fire !== null && owner !== null;
    const patch: Record<string, unknown> = {
      quiet_open_min: dec.quiet_open_min,
      last_check_at: now.toISOString(),
      ...(dec.reset ? OUTAGE_RESET : {}),
      ...(announce ? { alert_state: dec.fire, outage_started_at: row.outage_started_at ?? row.last_seen_at, sms_sent: row.sms_sent + (dec.sms ? 1 : 0) } : {}),
    };
    // Claim first: two overlapping cron runs must not both send.
    if (!(await deps.claim(row, patch))) continue;
    if (!announce || !dec.fire || !owner) continue;

    const level = dec.fire;
    const text = offlineText(level, {
      till: row.name,
      hours: Math.floor(dec.silent_h),
      waiting: row.pending_count,
      blockInH: Math.max(0, Math.ceil(deps.limits.block_h - dec.silent_h)),
      blockH: deps.limits.block_h,
    });
    const saved = await deps.notify({ userId: owner, storeId: row.store_id, push: true, text, payload: { kind: "pos_offline", event: level, device_id: row.id, till: row.name } });
    if (!saved) {
      // Nothing reached the owner: undo the claim so the next tick tries again.
      await deps.claim({ ...row, alert_state: level, last_check_at: now.toISOString() }, { alert_state: row.alert_state, sms_sent: row.sms_sent, outage_started_at: row.outage_started_at });
      continue;
    }
    if (dec.sms) await deps.sendSms(owner, smsText(text.sms, isSmsLang(row.lang) ? row.lang : "fr")).catch((e) => console.error("[pos offline sms]", e));
    fired.push({ device_id: row.id, level });
  }
  return { checked: rows.length, fired };
}

// ─── Live dependencies ──────────────────────────────────────────────

const CANDIDATE_COLS =
  "id, store_id, name, lang, last_seen_at, closed_cleanly, pending_count, alert_state, quiet_open_min, last_check_at, sms_sent, outage_started_at, retired_at, store:stores(owner_id, name, hours, is_open, manual_override)";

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
    async loadCandidates(cutoffIso) {
      // Went quiet without a clean close, OR carries an outage that must be reset (a clean close, a retire).
      // PostgREST answers at most 1000 rows, so read in pages (stable order) until a short page.
      const PAGE = 1000;
      const out: Candidate[] = [];
      for (let from = 0; ; from += PAGE) {
        const { data, error } = await supabaseAdmin
          .from("pos_devices")
          .select(CANDIDATE_COLS)
          .or(`and(last_seen_at.lt.${cutoffIso},closed_cleanly.eq.false),alert_state.neq.none`)
          .order("id")
          .range(from, from + PAGE - 1);
        if (error) throw new Error(error.message);
        const rows = (data ?? []) as any[];
        for (const r of rows) {
          out.push({ ...r, alert_state: isAlertLevel(r.alert_state) ? (r.alert_state as AlertLevel) : "none", store: Array.isArray(r.store) ? (r.store[0] ?? null) : r.store } as Candidate);
        }
        if (rows.length < PAGE) break;
      }
      return out;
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

