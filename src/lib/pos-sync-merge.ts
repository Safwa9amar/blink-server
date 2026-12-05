// Blink POS offline sync — field-by-field merge of an edit made on a till (spec §5: "Edit of a
// product, customer, supplier, category, setting"). Pure. The row's `updated_at` is NOT used: it moves on
// every sale and every stock change, so "unchanged since" is judged on the fields a screen can edit.

const nothing = (v: unknown) => v === null || v === undefined || v === "";

/**
 * How a field is compared. Only the numeric kinds ever turn text into a number: a phone number, a barcode or a
 * tax id is text and "0550123456" is NOT "550123456".
 */
export type MergeKind = "text" | "money" | "quantity" | "number" | "date" | "boolean" | "list";
export type MergeFields<F extends string = string> = Record<F, MergeKind>;

const DAY = /^\d{4}-\d{2}-\d{2}/;

function sameNumber(a: unknown, b: unknown, scale: number): boolean {
  const na = typeof a === "number" ? a : /^\s*-?\d+(\.\d+)?\s*$/.test(String(a)) ? Number(a) : NaN;
  const nb = typeof b === "number" ? b : /^\s*-?\d+(\.\d+)?\s*$/.test(String(b)) ? Number(b) : NaN;
  if (Number.isNaN(na) || Number.isNaN(nb)) return String(a) === String(b);
  return Math.round(na * scale) === Math.round(nb * scale);
}

/** Equal as the screens see it: null = "" = missing; text exactly; money to the cent; quantities and numbers to 3 decimals; dates by day; lists in order. */
export function sameValue(kind: MergeKind, a: unknown, b: unknown): boolean {
  if (nothing(a) || nothing(b)) return nothing(a) && nothing(b);
  switch (kind) {
    case "list":
      return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((x, i) => sameValue("text", x, b[i]));
    case "boolean":
      return a === b;
    case "money":
      return sameNumber(a, b, 100);
    case "quantity":
    case "number":
      return sameNumber(a, b, 1000);
    case "date":
      return DAY.test(String(a)) && DAY.test(String(b)) ? String(a).slice(0, 10) === String(b).slice(0, 10) : String(a) === String(b);
    default:
      return String(a) === String(b);
  }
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
  fields: MergeFields<F>,
  current: Partial<Record<F, unknown>>,
  base: Partial<Record<F, unknown>>,
  changes: Partial<Record<F, unknown>>
): { apply: Partial<Record<F, unknown>>; conflicts: Conflict[]; same: F[] } {
  const apply: Partial<Record<F, unknown>> = {};
  const conflicts: Conflict[] = [];
  const same: F[] = [];
  for (const f of Object.keys(fields) as F[]) {
    if (!(f in changes)) continue;
    const kind = fields[f];
    const mine = changes[f];
    const theirs = current[f];
    if (sameValue(kind, theirs, mine)) same.push(f);
    else if (sameValue(kind, theirs, base[f])) apply[f] = mine;
    else conflicts.push({ field: f, base: base[f] ?? null, mine, theirs });
  }
  return { apply, conflicts, same };
}

/** For a delete: did anything the till knew about change? Only the fields present in `base` are compared. */
export function unchangedSince<F extends string>(
  fields: MergeFields<F>,
  current: Partial<Record<F, unknown>>,
  base: Partial<Record<F, unknown>>
): { ok: true } | { ok: false; fields: { field: string; base: unknown; theirs: unknown }[] } {
  const changed = (Object.keys(fields) as F[]).filter((f) => f in base && !sameValue(fields[f], current[f], base[f])).map((f) => ({ field: f as string, base: base[f] ?? null, theirs: current[f] ?? null }));
  return changed.length ? { ok: false, fields: changed } : { ok: true };
}
