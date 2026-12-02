// Abuse signals for a referral, computed from data we really have.
// device_tokens.token is unique per device, so "same device" can't be detected:
// use same address / same name / burst instead.

export type ReferralFlag = "same_address" | "same_name" | "burst";

export const BURST_COUNT = 5;
export const BURST_WINDOW_MS = 60 * 60 * 1000;

export type FlagAddress = { address?: string | null; latitude?: number | null; longitude?: number | null };
export type FlagPerson = { first_name?: string | null; last_name?: string | null };

/** Lowercase, accent-folded, punctuation-free, single-spaced. */
export function normalizeText(s: string | null | undefined): string {
  return (s ?? "")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

/** Order-insensitive full name ("Amine Benali" == "benali amine"); "" when unusable. */
export function nameKey(p: FlagPerson | null | undefined): string {
  const tokens = normalizeText([p?.first_name, p?.last_name].filter(Boolean).join(" "))
    .split(" ")
    .filter(Boolean);
  if (tokens.length < 2) return "";
  return tokens.sort().join(" ");
}

function addressKeys(a: FlagAddress): string[] {
  const keys: string[] = [];
  const text = normalizeText(a.address);
  if (text.length >= 8) keys.push(`t:${text}`);
  if (typeof a.latitude === "number" && typeof a.longitude === "number" && (a.latitude !== 0 || a.longitude !== 0)) {
    // 4 decimals is about 11 m.
    keys.push(`g:${a.latitude.toFixed(4)},${a.longitude.toFixed(4)}`);
  }
  return keys;
}

export function sharesAddress(a: FlagAddress[], b: FlagAddress[]): boolean {
  if (!a.length || !b.length) return false;
  const left = new Set(a.flatMap(addressKeys));
  return b.flatMap(addressKeys).some((k) => left.has(k));
}

/** True when `at` sits in a run of >= BURST_COUNT referrals of one referrer within BURST_WINDOW_MS. */
export function isBurst(at: string, referrerCreatedAts: string[]): boolean {
  const t = new Date(at).getTime();
  if (!Number.isFinite(t)) return false;
  // Window anchored on each neighbour: any BURST_COUNT-run containing `t`.
  const times = referrerCreatedAts.map((s) => new Date(s).getTime()).filter(Number.isFinite).sort((x, y) => x - y);
  for (let i = 0; i + BURST_COUNT - 1 < times.length; i++) {
    const lo = times[i];
    const hi = times[i + BURST_COUNT - 1];
    if (hi - lo <= BURST_WINDOW_MS && t >= lo && t <= hi) return true;
  }
  return false;
}

export function computeReferralFlags(input: {
  createdAt: string;
  referrer: FlagPerson | null;
  friend: FlagPerson | null;
  referrerAddresses: FlagAddress[];
  friendAddresses: FlagAddress[];
  referrerCreatedAts: string[];
}): ReferralFlag[] {
  const flags: ReferralFlag[] = [];
  if (sharesAddress(input.referrerAddresses, input.friendAddresses)) flags.push("same_address");
  const a = nameKey(input.referrer);
  if (a && a === nameKey(input.friend)) flags.push("same_name");
  if (isBurst(input.createdAt, input.referrerCreatedAts)) flags.push("burst");
  return flags;
}
