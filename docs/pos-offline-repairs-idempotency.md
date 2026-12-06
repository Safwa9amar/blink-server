# Offline `api.call` and the repair routes: NOT exactly-once (I3)

**Status: known gap. The repairs feature is switched off in the POS app. This migration MUST be done before it is switched on.**

`api.call` (src/lib/pos-sync-api-call.ts) replays a queued POS write in-process and sends `Idempotency-Key: <op_id>`. Only two
routes honour the key today (`POST /pos/reports/history`, `POST /pos/zakat/payments`: the key becomes the row's primary key). The
repair routes go through SQL functions that generate their own ids, so a second dispatch of the same op creates a second row. A
second dispatch happens in normal use when: the process dies after the route committed but before the op's result was stored (claim
taken over after 60 s); a push runs longer than 60 s while the till retries; the route commits and then answers 5xx (or the
in-process call times out) and the op is retried.

Consequences: a duplicate repair ticket, a duplicate part, a duplicate note, and a DOUBLE CASH PAYMENT on a ticket.

## Routes affected (all still on the allowlist, marked in the code)
`POST /pos/repairs`, `POST /pos/repairs/:id/parts`, `POST /pos/repairs/:id/payments`, `POST /pos/repairs/purchases`
(also `/:id/events`, `/:id/warranty`, `/purchases/items/:itemId/assign` and the DELETE/PATCH/collect/status calls, which are either
harmless to repeat or answer a false 404 / 4xx on the second run).

## Migration needed (one new file in supabase/migrations/, then `db:push`; Drizzle schema first, per schema-ownership)
Add a nullable `op_id uuid` column and a unique index per table, scoped by store so one store cannot probe another's ids:

| table | column | unique index |
|---|---|---|
| `pos_repair_jobs` | `op_id uuid null` | `unique (store_id, op_id) where op_id is not null` |
| `pos_repair_parts` | `op_id uuid null` | `unique (store_id, op_id) where op_id is not null` |
| `pos_repair_payments` | `op_id uuid null` | `unique (store_id, op_id) where op_id is not null` |
| `pos_repair_status_events` | `op_id uuid null` (for `/events`) | `unique (store_id, op_id) where op_id is not null` |
| `pos_part_purchases` (receipt table behind `pos_part_purchase_create`) | `op_id uuid null` | `unique (store_id, op_id) where op_id is not null` |

Add a trailing parameter `p_op uuid default null` to each function (keep the old signature working, or drop and recreate the
callers in the same migration):
`pos_repair_create(p_store, p_staff, p_actor, p jsonb, p_op uuid default null)`,
`pos_repair_add_part(..., p_unit_price numeric, p_op uuid default null)`,
`pos_repair_add_payment(..., p_method text, p_op uuid default null)`,
`pos_repair_add_event(..., p_notified boolean, p_op uuid default null)`,
`pos_repair_open_warranty(..., p_problem text, p_op uuid default null)`,
`pos_part_purchase_create(p_store, p_staff, p_actor, p jsonb, p_op uuid default null)`.

Inside each function, when `p_op is not null`: first `select ... where store_id = p_store and op_id = p_op`; if a row exists, return
the SAME result shape as the first run WITHOUT any side effect (no stock movement, no ticket number consumed, no cash entry).
Otherwise do the work and insert with `op_id = p_op`; the unique index makes a race atomic (catch `unique_violation` and return the
winner). Take the lookup inside the function's existing row lock on the job (`for update`), so two concurrent dispatches serialise.

Then in `src/routes/pos/repairs/*.ts` read the key with `idempotencyKey(trustedIdempotencyHeader(c))`
(lib/pos-replay-trust.ts) and pass it as `p_op`. Add tests like `src/lib/pos-sync-api-call.test.ts` ("exactly once") for each route,
and only then switch the repairs feature on in the app.
