// The SMS a shop sends a customer who owes it money (POST /pos/customers/{id}/remind-sms).
// The text is always written here, from the customer's own row: the till never supplies it,
// so the gateway cannot be used to send arbitrary texts.

export const REMINDER_LANGS = ["ar", "fr", "en"] as const;
export type ReminderLang = (typeof REMINDER_LANGS)[number];

/** A customer is not texted again within this time (double clicks, two tills, impatience). */
export const REMINDER_MIN_GAP_MS = 60 * 60 * 1000;
/** Most reminders one store may send per day from one server process (each one costs an SMS). */
export const REMINDER_DAILY_CAP = 100;

/**
 * 11510 -> "11 510,00" / "11,510.00": plain digits, no currency symbol the phone may not have.
 *
 * Arabic: the thousands gap and the gap before the unit are NO-BREAK spaces. With an ordinary space a phone
 * wraps the amount over two lines ("14" / "630,00") and, in right-to-left text, shows the two halves in the
 * wrong order; a no-break space keeps it on one line as one left-to-right number. The Arabic text is a
 * Unicode SMS already, so this costs nothing. French and English keep ordinary spaces: a no-break space
 * would turn a one-part GSM text into a two-part Unicode one.
 */
const NBSP = "\u00a0";
export function reminderAmount(amount: number, lang: ReminderLang): string {
  const [int, dec] = (Math.round(amount * 100) / 100).toFixed(2).split(".");
  const group = (sep: string) => int.replace(/\B(?=(\d{3})+(?!\d))/g, sep);
  if (lang === "en") return `${group(",")}.${dec} DA`;
  if (lang === "fr") return `${group(" ")},${dec} DA`;
  return `${group(NBSP)},${dec}${NBSP}دج`;
}

/** Friendly, short, no technical words: who, how much, at which shop. */
export function debtReminderSms(c: { name: string; balance: number; shop: string | null }, lang: ReminderLang): string {
  const name = c.name.trim();
  const shop = c.shop?.trim() ?? "";
  const amount = reminderAmount(c.balance, lang);
  const text =
    lang === "ar"
      ? `مرحبا ${name}، نذكّركم بلطف أن المبلغ الباقي عليكم ${shop ? `لدى «${shop}»` : "لدينا"} هو ${amount}. شكرا لكم.`
      : lang === "fr"
        ? `Bonjour ${name}, petit rappel : il vous reste ${amount} à régler ${shop ? `chez ${shop}` : "chez nous"}. Merci.`
        : `Hello ${name}, a friendly reminder: you still owe ${amount} ${shop ? `at ${shop}` : "at our shop"}. Thank you.`;
  return text.length > 480 ? `${text.slice(0, 479).trimEnd()}…` : text;
}

/** True when the customer was reminded too recently to be texted again. */
export function remindedRecently(lastRemindedAt: string | null | undefined, now: Date, gapMs = REMINDER_MIN_GAP_MS): boolean {
  if (!lastRemindedAt) return false;
  const at = new Date(lastRemindedAt).getTime();
  return Number.isFinite(at) && now.getTime() - at < gapMs;
}

/** Counts reminders per store and day in memory; `take` answers false once the day's cap is reached. */
export function createDailyCap(cap = REMINDER_DAILY_CAP) {
  const sent = new Map<string, number>();
  const key = (storeId: string, now: Date) => `${storeId}:${now.toISOString().slice(0, 10)}`;
  return {
    take(storeId: string, now: Date): boolean {
      const k = key(storeId, now);
      const n = sent.get(k) ?? 0;
      if (n >= cap) return false;
      // Yesterday's counters are of no use any more.
      if (sent.size > 500) for (const old of sent.keys()) if (!old.endsWith(k.slice(-10))) sent.delete(old);
      sent.set(k, n + 1);
      return true;
    },
    /** The text did not go out: give the slot back. */
    release(storeId: string, now: Date) {
      const k = key(storeId, now);
      const n = sent.get(k) ?? 0;
      if (n > 0) sent.set(k, n - 1);
    },
  };
}
