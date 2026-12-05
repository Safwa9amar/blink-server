// Blink POS offline — when to tell the owner a till is offline (spec §9). PURE: no I/O, no clock of its own.
// The database and notification side is pos-offline-notify.ts.
import type { OfflineLimits } from "./pos-sync";
import { isSmsLang, type SmsSource } from "./sms-text";

/** No contact for this long = the till "went quiet". Heartbeats come every 2 minutes (5 at worst, backing off). */
export const QUIET_MS = 20 * 60_000;
/** The last warning starts this long before the block (60 h with the default 72 h). */
export const LAST_WARNING_BEFORE_BLOCK_H = 12;
/** The 60 h / 72 h levels also need this much silence while the store was open. */
export const OPEN_GRACE_MIN = 120;
/** A till that reported nothing waiting needs this many open hours of silence for the first level. */
export const EMPTY_QUEUE_WARN_H = 24;
/** One cron gap counts for at most this long (a cron that was down for a day must not add a day). */
export const MAX_TICK_MIN = 30;
export const MAX_SMS_PER_OUTAGE = 2;
/** An operation older than this when it reaches the server was queued while the till was cut off. */
export const BACKLOG_AGE_MS = QUIET_MS;
/** "Synced N records" is announced only for at least this many late records, or after an alert. */
export const SYNCED_MIN_RECORDS = 25;
export const REVIEW_NOTIFY_EVERY_MS = 60 * 60_000;

/** A till silent for this long past the last level (the block) is abandoned: the cron stops looking at it. */
export const ABANDONED_AFTER_LAST_LEVEL_H = 14 * 24;
/** One cron run looks at no more tills than this (oldest alert first); the rest wait for the next run. */
export const MAX_CHECKED_PER_RUN = 2000;

export type AlertLevel = "none" | "warned" | "last_warning" | "blocked";
export type FiredLevel = Exclude<AlertLevel, "none">;
const RANK: Record<AlertLevel, number> = { none: 0, warned: 1, last_warning: 2, blocked: 3 };

export const isAlertLevel = (v: unknown): v is AlertLevel => typeof v === "string" && Object.prototype.hasOwnProperty.call(RANK, v);

/** `true` open, `false` closed by its schedule, `null` unknown (counted as open). */
export type StoreOpen = boolean | null;

export interface AlertDevice {
  last_seen_at: string | null;
  closed_cleanly: boolean;
  pending_count: number;
  alert_state: AlertLevel;
  quiet_open_min: number;
  last_check_at: string | null;
  sms_sent: number;
  retired_at: string | null;
}

export interface AlertDecision {
  /** New value for `pos_devices.quiet_open_min`. */
  quiet_open_min: number;
  /** The level to announce now, or null. */
  fire: FiredLevel | null;
  sms: boolean;
  /** The outage is over for another reason (till retired): clear the outage columns. */
  reset: boolean;
  /** Hours since the last contact. */
  silent_h: number;
}

/** Minutes of silence while the store was open, after this tick. */
export function nextQuietOpenMin(d: Pick<AlertDevice, "last_seen_at" | "quiet_open_min" | "last_check_at">, now: Date, storeOpen: StoreOpen): number {
  const seen = d.last_seen_at ? Date.parse(d.last_seen_at) : NaN;
  if (Number.isNaN(seen) || storeOpen === false) return d.quiet_open_min;
  const checked = d.last_check_at ? Date.parse(d.last_check_at) : NaN;
  const from = Number.isNaN(checked) ? seen : Math.max(seen, checked);
  const gapMin = Math.min(MAX_TICK_MIN, Math.max(0, (now.getTime() - from) / 60_000));
  return Math.round(d.quiet_open_min + gapMin);
}

export function decideOfflineAlert(d: AlertDevice, now: Date, limits: OfflineLimits, storeOpen: StoreOpen): AlertDecision {
  const seen = d.last_seen_at ? Date.parse(d.last_seen_at) : NaN;
  const silentMs = Number.isNaN(seen) ? 0 : Math.max(0, now.getTime() - seen);
  const silent_h = silentMs / 3_600_000;
  const idle = (reset: boolean): AlertDecision => ({ quiet_open_min: 0, fire: null, sms: false, reset, silent_h });

  if (d.retired_at) return idle(d.alert_state !== "none");
  const quiet = !Number.isNaN(seen) && silentMs >= QUIET_MS;
  const closedCleanly = d.closed_cleanly && d.pending_count === 0;
  if (!quiet || closedCleanly) return idle(false);

  const open = nextQuietOpenMin(d, now, storeOpen);
  const warnH = d.pending_count > 0 ? limits.warn_h : Math.max(limits.warn_h, EMPTY_QUEUE_WARN_H);
  const lastH = Math.max(limits.warn_h, limits.block_h - LAST_WARNING_BEFORE_BLOCK_H);
  // Strictly more than the grace: the first open tick after a closed spell counts a gap that was partly closed.
  const confirmed = open > OPEN_GRACE_MIN;

  let target: AlertLevel = "none";
  if (confirmed && silent_h >= limits.block_h) target = "blocked";
  else if (confirmed && silent_h >= lastH) target = "last_warning";
  else if (open / 60 >= warnH) target = "warned";

  const fire = storeOpen !== false && RANK[target] > RANK[d.alert_state] ? (target as FiredLevel) : null;
  const sms = (fire === "last_warning" || fire === "blocked") && d.sms_sent < MAX_SMS_PER_OUTAGE;
  return { quiet_open_min: open, fire, sms, reset: false, silent_h };
}

/**
 * Is this till left out of the check? A retired till only matters while it still carries an alert (to close it);
 * a till silent for more than 14 days past its last level is abandoned.
 */
export function isIgnored(d: Pick<AlertDevice, "retired_at" | "alert_state" | "last_seen_at">, now: Date, limits: OfflineLimits): boolean {
  if (d.retired_at) return d.alert_state === "none";
  const seen = d.last_seen_at ? Date.parse(d.last_seen_at) : NaN;
  if (Number.isNaN(seen)) return false;
  return (now.getTime() - seen) / 3_600_000 > limits.block_h + ABANDONED_AFTER_LAST_LEVEL_H;
}

/**
 * The `pos_devices` columns to write after a check, or null when nothing differs from what is stored (a till that
 * is simply fine costs no write). `last_check_at` is bookkeeping and never a reason to write on its own.
 */
export function checkPatch(
  row: Pick<AlertDevice, "quiet_open_min" | "alert_state" | "sms_sent"> & { outage_started_at: string | null; last_seen_at: string | null },
  dec: Pick<AlertDecision, "quiet_open_min" | "fire" | "sms" | "reset">,
  announce: boolean,
  now: Date
): Record<string, unknown> | null {
  const patch: Record<string, unknown> = {};
  if (dec.quiet_open_min !== row.quiet_open_min) patch.quiet_open_min = dec.quiet_open_min;
  // A reset is only asked for while the till still carries an alert, so it always changes something.
  if (dec.reset) Object.assign(patch, OUTAGE_RESET);
  if (announce && dec.fire) {
    patch.alert_state = dec.fire;
    patch.outage_started_at = row.outage_started_at ?? row.last_seen_at;
    patch.sms_sent = row.sms_sent + (dec.sms ? 1 : 0);
  }
  if (!Object.keys(patch).length) return null;
  patch.last_check_at = now.toISOString();
  return patch;
}

// ─── Heartbeat and push ─────────────────────────────────────────────

export interface PrevDevice {
  alert_state: AlertLevel;
  backlog_ops: number;
  outage_started_at: string | null;
  review_notified_at: string | null;
  sms_sent: number;
}

/** The `pos_devices` update for one heartbeat. */
export function heartbeatPatch(
  body: { pending: number; oldest_pending_at?: string | null; closing?: boolean; lang?: string; app_version?: string },
  now: Date
) {
  return {
    last_seen_at: now.toISOString(),
    pending_count: body.pending,
    oldest_pending_at: body.oldest_pending_at ?? null,
    // The beacon only counts as a clean close when nothing was left waiting.
    closed_cleanly: body.closing === true && body.pending === 0,
    quiet_open_min: 0,
    ...(isSmsLang(body.lang) ? { lang: body.lang } : {}),
    ...(body.app_version ? { app_version: body.app_version } : {}),
  };
}

/** Columns added by the alerts migration (20261211): written apart, so a server deployed before it still records contact. */
export const STAGE4_DEVICE_COLUMNS = ["quiet_open_min", "lang", "outage_started_at", "last_check_at", "sms_sent", "backlog_ops", "review_notified_at"] as const;
export function splitStage4(patch: Record<string, unknown>): { core: Record<string, unknown>; stage4: Record<string, unknown> } {
  const core: Record<string, unknown> = {};
  const stage4: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(patch)) ((STAGE4_DEVICE_COLUMNS as readonly string[]).includes(k) ? stage4 : core)[k] = v;
  return { core, stage4 };
}

/** The outage ends at the first heartbeat that reports an empty queue after an alert or a late backlog. */
export const outageIsOver = (prev: PrevDevice, pendingNow: number) => pendingNow === 0 && (prev.alert_state !== "none" || prev.backlog_ops > 0);

export const OUTAGE_RESET = { alert_state: "none", sms_sent: 0, backlog_ops: 0, outage_started_at: null } as const;

/** Late, new, settled operations of one push (a retry or an already-known operation is not backlog). */
export function countBacklog(
  ops: { op_id: string; occurred_at: string }[],
  results: { op_id: string; status: string; duplicate: boolean }[],
  now: Date
): number {
  const when = new Map(ops.map((o) => [o.op_id, Date.parse(o.occurred_at)]));
  let n = 0;
  for (const r of results) {
    if (r.duplicate || r.status === "retry") continue;
    const t = when.get(r.op_id);
    if (t !== undefined && !Number.isNaN(t) && now.getTime() - t >= BACKLOG_AGE_MS) n++;
  }
  return n;
}

export type SyncedNote = { kind: "pos_sync_review"; push: true } | { kind: "pos_offline"; push: false } | null;

/** What the owner is told when an outage ends. */
export function syncedNote(prev: PrevDevice, reviewCount: number): SyncedNote {
  if (reviewCount > 0) return { kind: "pos_sync_review", push: true };
  if (prev.alert_state !== "none" || prev.backlog_ops >= SYNCED_MIN_RECORDS) return { kind: "pos_offline", push: false };
  return null;
}

export function reviewDue(lastNotifiedAt: string | null, now: Date): boolean {
  const last = lastNotifiedAt ? Date.parse(lastNotifiedAt) : NaN;
  return Number.isNaN(last) || now.getTime() - last >= REVIEW_NOTIFY_EVERY_MS;
}

// ─── Texts (en / fr / ar). The Arabic keeps the number after the noun, so no plural forms are needed. ──

export interface Copy {
  title: string;
  description: string;
}
export interface AlertText {
  en: Copy;
  fr: Copy;
  ar: Copy;
  /** The SMS, written to be understood on its own: `smsText(sms, lang)` gives "Blink: <what happened>\n<what is at risk, what to do>". */
  sms: SmsSource;
}

const recsEn = (n: number) => (n === 1 ? "1 record is" : `${n} records are`);
const recsFr = (n: number) => (n === 1 ? "1 enregistrement est enregistré" : `${n} enregistrements sont enregistrés`);

interface OfflineCtx {
  till: string;
  /** Whole hours without contact. */
  hours: number;
  /** Records the till reported waiting at its last contact. */
  waiting: number;
  /** Hours left before it stops selling. */
  blockInH: number;
  blockH: number;
  /** The store's name; the SMS names it because an owner may have several stores. */
  store?: string | null;
}

/** Owners read the offline SMS in Arabic, whatever language the till's screen uses. */
export const OFFLINE_SMS_LANG = "ar" as const;

function smsOf(en: Copy, fr: Copy, ar: Copy, a: { en: string; fr: string; ar: string }): SmsSource {
  return {
    title: en.title,
    description: a.en,
    content_eng: { title: en.title, description: a.en },
    content_fr: { title: fr.title, description: a.fr },
    content_ar: { title: ar.title, description: a.ar },
  };
}

/**
 * The SMS for an offline till. Unlike the in-app notice it has no screen around it, so it says which till of which
 * store, for how long, what is at risk, when selling stops and exactly what to do.
 */
function offlineSms(level: FiredLevel, c: OfflineCtx): SmsSource {
  const store = c.store?.trim() ?? "";
  const inEn = store ? ` at your store ${store}` : "";
  const inFr = store ? ` de votre magasin ${store}` : "";
  const inAr = store ? ` في متجركم «${store}»` : "";
  const wEn = c.waiting > 0 ? `\nRecords that have not reached us yet: ${c.waiting} (saved only on that PC).` : "";
  const wFr = c.waiting > 0 ? `\nEnregistrements pas encore reçus : ${c.waiting} (gardés uniquement sur ce PC).` : "";
  const wAr = c.waiting > 0 ? `\nعدد العمليات التي لم تصلنا بعد: ${c.waiting} (محفوظة على ذلك الحاسوب فقط).` : "";
  const t =
    level === "blocked"
      ? {
          en: [
            `Hello, the till "${c.till}"${inEn} has stopped recording sales because it has had no internet for ${c.hours} h.`,
            `${wEn.trimStart()}${wEn ? "\n" : ""}To sell again: connect that PC to the internet and open Blink POS. If that is not possible, download the "rescue file" on that PC and upload it from another till, on the Sync page.`,
          ],
          fr: [
            `Bonjour, la caisse « ${c.till} »${inFr} n'enregistre plus de ventes car elle est sans internet depuis ${c.hours} h.`,
            `${wFr.trimStart()}${wFr ? "\n" : ""}Pour revendre : connectez ce PC à internet et ouvrez Blink POS. Si c'est impossible, téléchargez le « fichier de secours » sur ce PC et envoyez-le depuis une autre caisse, page Synchronisation.`,
          ],
          ar: [
            `مرحباً، صندوق البيع «${c.till}»${inAr} توقف عن تسجيل المبيعات لأنه بدون انترنيت منذ ${c.hours} ساعة.`,
            `${wAr.trimStart()}${wAr ? "\n" : ""}لإعادة البيع: صِلوا ذلك الحاسوب بالانترنيت وافتحوا Blink POS. إن لم يكن ذلك ممكناً، نزّلوا «ملف الإنقاذ» من ذلك الحاسوب وارفعوه من صندوق آخر في صفحة «المزامنة».`,
          ],
        }
      : {
          en: [
            `Hello, the till "${c.till}"${inEn} has had no internet for ${c.hours} h.`,
            `${wEn.trimStart()}${wEn ? "\n" : ""}To keep selling, just connect that PC to the internet and open Blink POS within ${c.blockInH} h: everything is then sent by itself. After that the till stops recording new sales. Thank you.`,
          ],
          fr: [
            `Bonjour, la caisse « ${c.till} »${inFr} est sans internet depuis ${c.hours} h.`,
            `${wFr.trimStart()}${wFr ? "\n" : ""}Pour continuer à vendre, il suffit de connecter ce PC à internet et d'ouvrir Blink POS dans les ${c.blockInH} h : tout sera envoyé automatiquement. Passé ce délai, la caisse n'enregistrera plus de ventes. Merci.`,
          ],
          ar: [
            `مرحباً، صندوق البيع «${c.till}»${inAr} بدون انترنيت منذ ${c.hours} ساعة.`,
            `${wAr.trimStart()}${wAr ? "\n" : ""}حتى لا يتوقف البيع، يكفي أن تصلوا ذلك الحاسوب بالانترنيت وتفتحوا Blink POS خلال ${c.blockInH} ساعة، وسيُرسل كل شيء تلقائياً. بعد هذه المدة لن يسجّل الصندوق مبيعات جديدة. شكراً لكم.`,
          ],
        };
  return {
    title: t.en[0],
    description: t.en[1],
    content_eng: { title: t.en[0], description: t.en[1] },
    content_fr: { title: t.fr[0], description: t.fr[1] },
    content_ar: { title: t.ar[0], description: t.ar[1] },
  };
}

export function offlineText(level: FiredLevel, c: OfflineCtx): AlertText {
  const wEn = c.waiting > 0 ? ` ${recsEn(c.waiting)} saved only on that PC.` : "";
  const wFr = c.waiting > 0 ? ` ${recsFr(c.waiting)} uniquement sur ce PC.` : "";
  const wAr = c.waiting > 0 ? ` السجلات المحفوظة على ذلك الحاسوب فقط: ${c.waiting}.` : "";
  if (level === "warned") {
    const en = { title: `${c.till} is offline`, description: `${c.till} has not reached Blink for ${c.hours} h.${wEn} It stops selling in ${c.blockInH} h. Check its internet connection.` };
    const fr = { title: `${c.till} est hors ligne`, description: `${c.till} n'a pas joint Blink depuis ${c.hours} h.${wFr} Elle cessera de vendre dans ${c.blockInH} h. Vérifiez sa connexion internet.` };
    const ar = { title: `${c.till} بدون انترنيت`, description: `لم يتصل ${c.till} بـ Blink منذ ${c.hours} ساعة.${wAr} سيتوقف عن البيع بعد ${c.blockInH} ساعة. تحقق من اتصاله بالانترنيت.` };
    return { en, fr, ar, sms: offlineSms(level, c) };
  }
  if (level === "last_warning") {
    const en = { title: `${c.till} stops selling in ${c.blockInH} h`, description: `${c.till} has been offline for ${c.hours} h.${wEn} At ${c.blockH} h it cannot record new sales until it syncs. Connect it to the internet now.` };
    const fr = { title: `${c.till} cessera de vendre dans ${c.blockInH} h`, description: `${c.till} est hors ligne depuis ${c.hours} h.${wFr} À ${c.blockH} h elle ne pourra plus enregistrer de ventes tant qu'elle ne s'est pas synchronisée. Connectez-la à internet maintenant.` };
    const ar = { title: `سيتوقف ${c.till} عن البيع بعد ${c.blockInH} ساعة`, description: `${c.till} بدون انترنيت منذ ${c.hours} ساعة.${wAr} عند ${c.blockH} ساعة لن يتمكن من تسجيل مبيعات جديدة حتى يتزامن. صله بالانترنيت الآن.` };
    return { en, fr, ar, sms: offlineSms(level, c) };
  }
  const en = { title: `${c.till} stopped selling`, description: `${c.till} has been offline for ${c.hours} h and can no longer record new sales.${wEn} Connect it to the internet, or download its rescue file and upload it from another till in Sync.` };
  const fr = { title: `${c.till} a cessé de vendre`, description: `${c.till} est hors ligne depuis ${c.hours} h et ne peut plus enregistrer de ventes.${wFr} Connectez-la à internet, ou téléchargez son fichier de secours et envoyez-le depuis une autre caisse dans Synchronisation.` };
  const ar = { title: `توقف ${c.till} عن البيع`, description: `${c.till} بدون انترنيت منذ ${c.hours} ساعة ولم يعد بإمكانه تسجيل مبيعات جديدة.${wAr} صله بالانترنيت، أو نزّل ملف الإنقاذ وارفعه من صندوق آخر في المزامنة.` };
  return { en, fr, ar, sms: offlineSms(level, c) };
}

export function syncedText(c: { till: string; count: number }): AlertText {
  const en = { title: `${c.till} synced ${c.count} records`, description: `${c.till} is back online and all its saved records reached Blink.` };
  const fr = { title: `${c.till} a synchronisé ${c.count} enregistrements`, description: `${c.till} est de retour en ligne et tous ses enregistrements sont arrivés chez Blink.` };
  const ar = { title: `زامن ${c.till} ${c.count} سجلاً`, description: `عاد ${c.till} إلى الانترنيت ووصلت كل سجلاته المحفوظة إلى Blink.` };
  return { en, fr, ar, sms: smsOf(en, fr, ar, { en: "", fr: "", ar: "" }) };
}

export function reviewText(c: { till: string; count: number; synced: number }): AlertText {
  const en = { title: `${c.count} records need your review`, description: `${c.till} sent ${c.synced} records and ${c.count} of them need a look (a different price, a deleted product, a credit limit…). Open Sync to review them.` };
  const fr = { title: `${c.count} enregistrements à vérifier`, description: `${c.till} a envoyé ${c.synced} enregistrements dont ${c.count} demandent votre attention (prix différent, produit supprimé, plafond de crédit…). Ouvrez Synchronisation pour les vérifier.` };
  const ar = { title: `سجلات تحتاج مراجعتك: ${c.count}`, description: `أرسل ${c.till} ${c.synced} سجلاً، منها ${c.count} تحتاج إلى نظرة (سعر مختلف، منتج محذوف، حد الدين…). افتح المزامنة لمراجعتها.` };
  return { en, fr, ar, sms: smsOf(en, fr, ar, { en: "", fr: "", ar: "" }) };
}
