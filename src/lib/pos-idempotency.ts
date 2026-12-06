// Idempotent creates for replayed POS calls (see pos-sync-api-call.ts).
//
// The sync handler sends `Idempotency-Key: <op_id>` on every in-process replay. A create route whose table lets the client pick the
// row id (`id uuid PRIMARY KEY DEFAULT gen_random_uuid()`) uses the key AS the row id: if the process dies after the insert but
// before the op's result is stored, the op is dispatched again and finds its own row instead of inserting a second one. The
// primary key makes it atomic (a racing second insert fails with 23505). No migration, no extra table.
//
// A key naming a row of ANOTHER store is refused (idempotency_conflict), never read or overwritten.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The request's idempotency key when it is a UUID, else null (any other value is ignored). */
export function idempotencyKey(header: string | undefined | null): string | null {
  const v = header?.trim();
  return v && UUID.test(v) ? v.toLowerCase() : null;
}

type DbError = { message: string; code?: string };
export type CreateOnceResult<T> = { kind: "created" | "replayed"; data: T } | { kind: "conflict" } | { kind: "error"; message: string };

export interface CreateOnce<T> {
  key: string | null;
  /** Does a row with this id exist: in this store ("mine"), in another ("other"), or not at all. */
  exists(id: string): Promise<"mine" | "other" | null>;
  /** The row of this store with this id, as the route returns it. */
  load(id: string): Promise<T | null>;
  /** Insert the row, with `id` as its primary key when one is given (without a key: the database's own default). */
  insert(id: string | undefined): Promise<{ data: T | null; error: DbError | null }>;
}

export async function createOnce<T>(o: CreateOnce<T>): Promise<CreateOnceResult<T>> {
  if (o.key) {
    const seen = await o.exists(o.key);
    if (seen === "other") return { kind: "conflict" };
    if (seen === "mine") {
      const row = await o.load(o.key);
      if (row) return { kind: "replayed", data: row };
    }
  }
  const { data, error } = await o.insert(o.key ?? undefined);
  if (error || !data) {
    // Lost a race against the same key: the other insert is the record.
    if (o.key && error?.code === "23505") {
      const row = await o.load(o.key);
      if (row) return { kind: "replayed", data: row };
      return { kind: "conflict" };
    }
    return { kind: "error", message: error?.message ?? "Could not save." };
  }
  return { kind: "created", data };
}

export const IDEMPOTENCY_CONFLICT = { error: "This request key is already used by another record.", code: "idempotency_conflict" } as const;
