# Blink POS API (`/pos/*`)

Contract: `~/blink/docs/superpowers/specs/2026-11-29-blink-pos-design.md`. Schema: `src/db/schema/pos.ts`
(migration `supabase/migrations/20261129120000_blink_pos.sql`). Mounted in `src/app.ts` as `/pos`.

## Layout
`index.ts` applies `posAuth` to everything except `/pos/auth/{send-otp,verify-otp,oauth,select-store,handoff,refresh}` and `/pos/auth/onboarding*` (own bearer)
and mounts: `/auth`, `/me`, `/staff` (foundation) and one folder per domain at `/pos/<domain>`:
`catalog sales customers suppliers repairs finance reports settings orders sync`. Each domain `index.ts`
`export default router()` and defines paths **relative to its mount** (`"/"`, `"/{id}"`, `"/summary"` …).
Fill your own folder; don't edit another domain's. Wire sub-files like `routes/merchant/index.ts`
(`app.route("/", thing)`), one file per endpoint group.

## Who is calling — `getPos(c)`
```ts
import { getPos, requirePosRole } from "../../../middleware/pos-auth";
const { storeId, staff, sessionId } = getPos(c);   // staff: null (owner) | { id, role, name }
const userId = c.get("userId");                    // the Blink merchant (users.id) behind the till
const actor = { staff_id: staff?.id ?? null, actor_user_id: userId };  // columns on pos_* rows
```
- **storeId always comes from `getPos(c)`** — never from body/query. Every query filters `.eq("store_id", storeId)`.
  Rows you read by id must also be checked against `store_id` (`.eq("id", id).eq("store_id", storeId)`).
- Gate privileged routes **server-side** with `middleware: [requirePosRole("manager")] as const` in `createRoute`
  (owner always passes; staff pass when their role is listed). safwanPos gates: ADMIN -> `"manager"`,
  CASHIER -> `"cashier"`, PHONE_REPAIR -> `"repair"`; list several to allow several, e.g. `("manager","cashier")`.
  (Pass the array inline — a shared `const x = [..] as const` does not typecheck.)
- Declare `security: bearer`, tag `pos`, `createRoute` + Zod (`src/openapi/index.ts` `json`, `errorResponses`, `rowSchema`).
  Validators in `src/validators/pos-<domain>.ts`, pure rules in `src/lib/pos-<domain>.ts` (+ `.test.ts`).

## Conventions
- Errors: `{ error: string, code?: string }`; 400 validation/business, 401 token problems (the web app
  redirects to login / refreshes), 403 role denied (`code: "pos_role_denied"`), 404 not found **in this store**,
  409 `code: "stale"` for `expected_updated_at` guards on shared rows (`store_products`).
- snake_case JSON, ISO timestamps, numbers for money/quantity (numeric columns come back as JS numbers via PostgREST).
- Data access: `supabaseAdmin` (service role). The `pos_*` tables are service-role only (RLS, no policies).
- **Stored balances are only changed in SQL functions** (`pos_customers.balance`, `pos_suppliers.balance`,
  `pos_repair_jobs.paid_amount`, `store_products.stock` for POS writes): write them in your own migration
  `supabase/migrations/202611291210NN_pos_<domain>.sql` as `language plpgsql`, `security invoker`, then
  ```sql
  revoke execute on function public.pos_x(...) from public, anon, authenticated;
  grant execute on function public.pos_x(...) to service_role;
  ```
  and call from TS: `const { data, error } = await supabaseAdmin.rpc("pos_x", { p_store_id: storeId, ... })`.
  A raised exception arrives as `error.message` (use `raise exception 'code:...'` and map it to a 4xx).
  Validate on the scratch DB (spec §6).
- Stock: `store_products.stock` is `numeric(12,3)`. After a POS sale decremented stock, raise the same low-stock
  alert as online orders: `await notifyLowStock(storeId, [{ productId, before }])` (`src/lib/low-stock.ts`; `before` =
  stock before your decrement; return the pre-decrement stock from your SQL function). It only notifies when stock crosses
  the threshold (`min_stock` if > 0, else 5) and never throws.
- The till sells any product of the store regardless of `review_status` / `is_available`. Till price =
  `coalesce(pos_price, price)`. Product delete in the merchant app sets `product_id` null — keep the `*_title` snapshots.
- Phone matching for `pos_customers.phone_key`: `phoneKey()` from `src/lib/phone-key.ts` (last 9 digits).
- Money/quantity rounding: round to 2 / 3 decimals before writing.

## Auth endpoints (already built)
`POST /pos/auth/{send-otp,verify-otp,oauth,select-store,handoff,refresh,logout,switch-store}`, `GET /pos/me`,
`GET /pos/staff/pick`, `POST /pos/staff/{unlock,lock}`, `GET|POST /pos/staff`, `PATCH|DELETE /pos/staff/{id}`, owner-only `GET /pos/backup[/summary]`, `POST /pos/backup/restore[/preview]`;
app side `POST /merchant/pos/handoff`. Tokens: HS256 12 h access (`typ:"pos"`), rotating 30 d refresh.
Sign-up from the till: verify-otp and `POST /pos/auth/oauth` (Supabase Google/Apple access token) answer tokens, a store
picker, or `needs_onboarding` + a 60 min `pos_onboard` token (sub = Supabase auth user; never valid as a till token).
That token calls `GET /pos/auth/onboarding` (state), `POST /pos/auth/onboarding/{account,uploads,stores}` (merchant account
-> store with the app's wizard payload -> under review); each outcome response returns a fresh onboarding_token.
A token minted before an unlock/lock no longer matches the session -> 401 `stale_token` (client refreshes).
Existing merchant order endpoints (`/merchant/orders*`) also accept the POS token, scoped to its store
(`src/middleware/auth.ts`, `src/lib/pos-scope.ts`) — the orders domain does not need new auth code.

## Blink Cash wallet (owner)
The owner's wallet is `blink_wallets` role `merchant`: credited by online orders paid with Blink Cash (`order_earning`),
by top-ups and staff adjustments; debited by Flexy purchases and withdrawals. The till reads it from
`GET /pos/flexy/wallet/entries` (`?direction=in|out`): each line carries what is behind it (`order` = Flexy order,
`store_order` = the online order, `transaction` = the cash request) and the answer carries `balance / held / available / frozen`.
It does not depend on Flexy being configured. A withdrawal at an agent uses the app's own routes with the POS token
(`posMerchantAccess` "account": `GET /transactions`, `GET /transactions/{id}`, `POST /transactions/{quote,withdrawal}`,
`POST /transactions/{id}/cancel`). On those a POS session always acts on the MERCHANT wallet, whatever role the owner's
account is switched to in the app (`cashCallerRole` in `src/lib/blink-cash-role.ts`; `requireRole` treats a POS session as merchant).

## Offline sync (`/pos/sync`, stage 0)
`POST /heartbeat`, `POST /push`, `GET /pull`, `GET /devices`, `PATCH /devices/{id}`. Design:
`safwanPos/docs/superpowers/specs/2026-12-05-pos-offline-sync-design.md`.
- A till queues **operations** `{ op_id, seq, kind, occurred_at, payload }` and pushes them in order. `op_id` is the
  idempotency key (`pos_sync_ops`): a repeat returns the stored answer with `duplicate: true`.
- To make something work offline, add a handler to `src/lib/pos-sync-handlers.ts` that calls the same code as the online
  endpoint. Return an outcome for anything decided (`rejected` is final); **throw** only for failures worth retrying.
  A handler can run twice for one `op_id` after a crash: key its rows on a client id.
- To copy a table to the tills, add an entry to `PULL_TABLES` (`src/lib/pos-sync-pull.ts`) and a `pos_tombstone`
  delete trigger on the table. Drop cost fields for cashiers inside the entry.
- These three endpoints also answer while the till is locked (`allowedWhileLocked`).
