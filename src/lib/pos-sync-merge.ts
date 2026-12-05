// Blink POS offline sync — field-by-field merge of an edit made on a till (spec §5: "Edit of a
// product, customer, supplier, category, setting"). Pure. The row's `updated_at` is NOT used: it moves on
// every sale and every stock change, so "unchanged since" is judged on the fields a screen can edit.

const nothing = (v: unknown) => v === null || v === undefined || v === "";

/** Equal as the screens see it: null = "" = missing, numbers to 3 decimals, arrays in order, dates by day. */
export function sameValue(a: unknown, b: unknown): boolean {
  if (nothing(a) || nothing(b)) return nothing(a) && nothing(b);
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((x, i) => sameValue(x, b[i]));
  }
  if (typeof a === "boolean" || typeof b === "boolean") return a === b;
  const na = typeof a === "number" || /^-?\d+(\.\d+)?$/.test(String(a)) ? Number(a) : NaN;
  const nb = typeof b === "number" || /^-?\d+(\.\d+)?$/.test(String(b)) ? Number(b) : NaN;
  if (!Number.isNaN(na) && !Number.isNaN(nb)) return Math.abs(na - nb) < 0.0005;
  const day = /^\d{4}-\d{2}-\d{2}/;
  if (day.test(String(a)) && day.test(String(b))) return String(a).slice(0, 10) === String(b).slice(0, 10);
  return String(a) === String(b);
}

export interface Conflict {
  field: string;
  /** What the till saw when the person started editing. */
  base: unknown;
  /** What the person typed on the till. */
  mine: unknown;
  /** What the server has now (kept). */
  theirs: unknown;
}

/**
 * Splits an edit: `apply` = the fields safe to write; `conflicts` = the fields somebody else changed
 * meanwhile (server value stays); `same` = fields whose server value already is the new one.
 */
export function splitEdit<F extends string>(
  fields: readonly F[],
  current: Partial<Record<F, unknown>>,
  base: Partial<Record<F, unknown>>,
  changes: Partial<Record<F, unknown>>
): { apply: Partial<Record<F, unknown>>; conflicts: Conflict[]; same: F[] } {
  const apply: Partial<Record<F, unknown>> = {};
  const conflicts: Conflict[] = [];
  const same: F[] = [];
  for (const f of fields) {
    if (!(f in changes)) continue;
    const mine = changes[f];
    const theirs = current[f];
    if (sameValue(theirs, mine)) same.push(f);
    else if (sameValue(theirs, base[f])) apply[f] = mine;
    else conflicts.push({ field: f, base: base[f] ?? null, mine, theirs });
  }
  return { apply, conflicts, same };
}

/** For a delete: did anything the till knew about change? Only the fields present in `base` are compared. */
export function unchangedSince<F extends string>(
  fields: readonly F[],
  current: Partial<Record<F, unknown>>,
  base: Partial<Record<F, unknown>>
): { ok: true } | { ok: false; fields: { field: string; base: unknown; theirs: unknown }[] } {
  const changed = fields.filter((f) => f in base && !sameValue(current[f], base[f])).map((f) => ({ field: f as string, base: base[f] ?? null, theirs: current[f] ?? null }));
  return changed.length ? { ok: false, fields: changed } : { ok: true };
}
