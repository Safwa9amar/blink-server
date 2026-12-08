// Staff management of rider / agent perks (challenges + partner benefits).
// Pure rules live here (tested in perks-admin.test.ts); the routes only do I/O.
// Database triggers (20261202181000_growth_admin.sql) enforce the same freeze
// rule, so a join racing an edit still can't change a joined challenge.

export type Audience = "rider" | "agent" | "merchant";
export const AUDIENCES = ["rider", "agent", "merchant"] as const;

export const MAX_REWARD = 50_000;

export const AUDIENCE_CONFIG = {
  rider: {
    challenges: "rider_challenges",
    participants: "rider_challenge_participants",
    benefits: "rider_benefits",
    targetKey: "target_trips",
    categories: ["fuel", "maintenance", "other"],
  },
  agent: {
    challenges: "agent_challenges",
    participants: "agent_challenge_participants",
    benefits: "agent_benefits",
    targetKey: "target_operations",
    categories: ["supplies", "telecom", "other"],
  },
  merchant: {
    challenges: "merchant_challenges",
    participants: "merchant_challenge_participants",
    benefits: "merchant_benefits",
    targetKey: "target_orders",
    categories: ["supplies", "services", "other"],
  },
} as const;

type Row = Record<string, any>;

/** Columns nobody may change once a participant joined. */
export function frozenFields(audience: Audience): string[] {
  const common = ["reward_amount", "starts_at", "hour_from", "hour_to", "max_cancellations"];
  if (audience === "rider") return [...common, "target_trips"];
  if (audience === "merchant") return [...common, "target_orders"];
  return [...common, "target_operations", "operation_type"];
}

/** Columns a staff member may send for a challenge of this audience. */
function challengeFields(audience: Audience): string[] {
  return [
    "title", "image_url", "rules", "reward_amount", "hour_from", "hour_to", "max_cancellations",
    "starts_at", "ends_at", "is_active",
    ...(audience === "rider"
      ? ["target_trips"]
      : audience === "merchant"
        ? ["target_orders"]
        : ["target_operations", "operation_type"]),
  ];
}

export type Failure = { ok: false; status: 400 | 409; error: string; code?: string };
export type Success<T> = { ok: true; value: T };

const bad = (error: string): Failure => ({ ok: false, status: 400, error });

const isInt = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v);
const time = (v: unknown) => (v == null ? NaN : new Date(v as string).getTime());

/** Whole-row rules (reward range, target, hour window, dates). */
export function validateChallengeRow(audience: Audience, row: Row): Failure | null {
  if (typeof row.title !== "string" || !row.title.trim()) return bad("Title is required");
  if (typeof row.rules !== "string" || !row.rules.trim()) return bad("Rules are required");
  const reward = Number(row.reward_amount);
  if (!Number.isFinite(reward) || reward < 0 || reward > MAX_REWARD) {
    return bad(`Reward must be between 0 and ${MAX_REWARD.toLocaleString("en-US")} Da`);
  }
  const target = row[AUDIENCE_CONFIG[audience].targetKey];
  if (!isInt(target) || target < 1 || target > 100_000) return bad("Target must be a whole number of at least 1");
  if (audience === "agent" && row.operation_type != null && !["deposit", "withdrawal"].includes(row.operation_type)) {
    return bad("Operation type must be deposit or withdrawal");
  }
  const { hour_from: from, hour_to: to } = row;
  if ((from == null) !== (to == null)) return bad("Set both hours or neither");
  if (from != null) {
    if (!isInt(from) || from < 0 || from > 23) return bad("Start hour must be 0 to 23");
    if (!isInt(to) || to < 1 || to > 24) return bad("End hour must be 1 to 24");
  }
  if (row.max_cancellations != null && (!isInt(row.max_cancellations) || row.max_cancellations < 0)) {
    return bad("Max cancellations must be 0 or more");
  }
  const s = time(row.starts_at);
  const e = time(row.ends_at);
  if (!Number.isFinite(s) || !Number.isFinite(e)) return bad("Start and end dates are required");
  if (e <= s) return bad("The end date must be after the start date");
  return null;
}

/** Create: only known columns, defaults filled, then validated. */
export function buildChallengeInsert(audience: Audience, body: Row): Failure | Success<Row> {
  const cfg = AUDIENCE_CONFIG[audience];
  const others = ["target_trips", "target_operations", "target_orders"].filter((k) => k !== cfg.targetKey);
  if (others.some((k) => body[k] != null) || (audience !== "agent" && body.operation_type != null)) {
    return bad(`${audience} challenges use ${cfg.targetKey}${audience === "agent" ? " and operation_type" : ""}`);
  }
  const row: Row = {};
  for (const k of challengeFields(audience)) if (body[k] !== undefined) row[k] = body[k];
  row.is_active ??= true;
  const invalid = validateChallengeRow(audience, row);
  return invalid ?? { ok: true, value: row };
}

const sameValue = (key: string, a: unknown, b: unknown) => {
  if (a == null || b == null) return a == null && b == null;
  if (key === "starts_at" || key === "ends_at") return time(a) === time(b);
  if (typeof a === "number" || typeof b === "number" || key === "reward_amount") return Number(a) === Number(b);
  return a === b;
};

/**
 * Patch rules: the merged row must be valid; once anyone joined, the frozen
 * fields can't change, `ends_at` can only move later, and nothing is deleted.
 */
export function checkChallengePatch(
  audience: Audience,
  current: Row,
  patch: Row,
  joined: number
): Failure | Success<Row> {
  const allowed = new Set(challengeFields(audience));
  const update: Row = {};
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined) continue;
    if (!allowed.has(k)) return bad(`${k} can't be set on a ${audience} challenge`);
    update[k] = v;
  }
  if (!Object.keys(update).length) return bad("Nothing to update");

  const merged = { ...current, ...update };
  const invalid = validateChallengeRow(audience, merged);
  if (invalid) return invalid;

  if (joined > 0) {
    const frozen = frozenFields(audience).filter((k) => k in update && !sameValue(k, update[k], current[k]));
    if (frozen.length) {
      return {
        ok: false,
        status: 409,
        code: "has_participants",
        error: `Someone already joined this challenge: ${frozen.join(", ")} can't change. Deactivate it and create a new one.`,
      };
    }
    if ("ends_at" in update && time(update.ends_at) < time(current.ends_at)) {
      return {
        ok: false,
        status: 409,
        code: "has_participants",
        error: "Someone already joined this challenge: the end date can only move later.",
      };
    }
  }
  // Unchanged frozen values aren't written (keeps the DB guard quiet).
  for (const k of frozenFields(audience)) if (k in update && sameValue(k, update[k], current[k])) delete update[k];
  if ("ends_at" in update && sameValue("ends_at", update.ends_at, current.ends_at)) delete update.ends_at;
  return { ok: true, value: update };
}

export function canDeleteChallenge(joined: number): Failure | null {
  return joined > 0
    ? {
        ok: false,
        status: 409,
        code: "has_participants",
        error: "Someone already joined this challenge. Deactivate it instead of deleting it.",
      }
    : null;
}

/** The DB guard trigger raises `has_participants`. */
export function isHasParticipantsError(err: { message?: string } | null | undefined): boolean {
  return !!err?.message && err.message.includes("has_participants");
}

export type ParticipantStats = { joined: number; won: number; paid_out: number };

/** joined = everyone who ever took part, won = status won, paid_out = sum of won rewards. */
export function summarizeParticipants(rows: Row[]): Map<string, ParticipantStats> {
  const out = new Map<string, ParticipantStats>();
  for (const r of rows) {
    const s = out.get(r.challenge_id) ?? { joined: 0, won: 0, paid_out: 0 };
    s.joined += 1;
    if (r.status === "won") {
      s.won += 1;
      s.paid_out += Number(r.reward_amount ?? 0);
    }
    out.set(r.challenge_id, s);
  }
  return out;
}

const BENEFIT_FIELDS = [
  "partner_name", "offer_text", "offer_title", "subtext", "category", "image_url", "about_text",
  "redeem_steps", "terms", "phone", "location", "valid_until", "is_active", "sort_order",
] as const;

/** Benefit create (`partial` false) or patch (`partial` true): known columns, category per audience. */
export function buildBenefitWrite(audience: Audience, body: Row, partial: boolean): Failure | Success<Row> {
  const row: Row = {};
  for (const k of BENEFIT_FIELDS) if (body[k] !== undefined) row[k] = body[k];
  if (partial && !Object.keys(row).length) return bad("Nothing to update");
  if (!partial) {
    if (typeof row.partner_name !== "string" || !row.partner_name.trim()) return bad("Partner name is required");
    if (typeof row.offer_text !== "string" || !row.offer_text.trim()) return bad("Offer text is required");
    row.category ??= "other";
  }
  for (const k of ["partner_name", "offer_text"] as const) {
    if (k in row && (typeof row[k] !== "string" || !row[k].trim())) return bad(`${k} can't be empty`);
  }
  const categories = AUDIENCE_CONFIG[audience].categories as readonly string[];
  if ("category" in row && !categories.includes(row.category)) {
    return bad(`Category for ${audience} benefits must be one of: ${categories.join(", ")}`);
  }
  for (const k of ["redeem_steps", "terms"] as const) {
    if (k in row && (!Array.isArray(row[k]) || row[k].some((s: unknown) => typeof s !== "string"))) {
      return bad(`${k} must be a list of text`);
    }
  }
  if ("valid_until" in row && row.valid_until != null && !Number.isFinite(time(row.valid_until))) {
    return bad("valid_until must be a date");
  }
  return { ok: true, value: row };
}
