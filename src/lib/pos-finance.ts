// Blink POS finance — pure rules (no I/O). Ported from safwanPos src/lib/people.ts +
// src/lib/person-names.ts. Everyone at the till signs in with the same account, so each
// income / expense entry carries the typed name of the person who put the money in or
// took it out; spellings that differ only by case/whitespace are one person.

export const roundMoney = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;

export interface PersonTotals {
  name: string;
  /** Capital / other-income entries: money this person put in. */
  put_in: number;
  /** Expense entries: money this person took out. */
  taken_out: number;
}

/** "  hamza   s " and "Hamza S" are the same person. */
export function personKey(name: string): string {
  return name.trim().replace(/\s+/g, " ").toLowerCase();
}

export function cleanPersonName(name: string): string {
  return name.trim().replace(/\s+/g, " ");
}

export interface PersonSumRow {
  source: "income" | "expense";
  person_name: string | null;
  total: number;
}

/** Merges per-name sums from both tables into one row per person (first spelling wins). */
export function mergePersonTotals(rows: PersonSumRow[]): PersonTotals[] {
  const people = new Map<string, PersonTotals>();
  for (const row of rows) {
    if (!row.person_name?.trim()) continue;
    const key = personKey(row.person_name);
    const person = people.get(key) ?? { name: cleanPersonName(row.person_name), put_in: 0, taken_out: 0 };
    const field = row.source === "income" ? "put_in" : "taken_out";
    person[field] = roundMoney(person[field] + Number(row.total ?? 0));
    people.set(key, person);
  }
  return [...people.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/** The name to store: an existing person's spelling when it matches ("hamza" files under "Hamza"). */
export function canonicalPersonName(known: PersonTotals[], typed: string): string {
  const cleaned = cleanPersonName(typed);
  const key = personKey(cleaned);
  return known.find((p) => personKey(p.name) === key)?.name ?? cleaned;
}
