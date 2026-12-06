# Staff MCP server

A [Model Context Protocol](https://modelcontextprotocol.io) endpoint for Blink ops/admin staff to use from AI clients (Claude Desktop, Claude Code, any MCP client): **81 read tools** and **42 write tools** (dry-run first, see [Write tools](#write-tools)). It is not used by the in-app support bot. The dashboard assistant gets the same tools, but its write calls only ever produce proposals that the staff member confirms in the chat (see [Dashboard assistant](#dashboard-assistant)).

- Endpoint (Streamable HTTP, stateless): `https://blink-server-q4ey.onrender.com/mcp`
- Hot spare: `https://blink-server-spare.onrender.com/mcp`
- Code: `src/mcp/` (`route.ts` transport, `auth.ts`, `server.ts`, `registry.ts`, `tools/*`), pure helpers in `src/lib/mcp-token.ts` and `src/lib/mcp-util.ts`, tests in `src/lib/mcp*.test.ts` (`mcp-writes.test.ts` covers the write framework).

## Getting a token

Create a personal token in the dashboard (staff area). It looks like `blk_mcp_<43 chars>` and is shown once. The server stores only `sha256(token)` hex (`staff_mcp_tokens.token_hash`) plus a 12-char display prefix. Tokens can expire and can be revoked.

## Connect

Claude Code:

```bash
claude mcp add --transport http blink https://blink-server-q4ey.onrender.com/mcp \
  --header "Authorization: Bearer blk_mcp_..."
```

Claude Desktop (`claude_desktop_config.json`, via the `mcp-remote` bridge):

```json
{
  "mcpServers": {
    "blink": {
      "command": "npx",
      "args": [
        "-y", "mcp-remote",
        "https://blink-server-q4ey.onrender.com/mcp",
        "--header", "Authorization: Bearer blk_mcp_..."
      ]
    }
  }
}
```

## Tools

Money is DZD. Lists return `{ items, total, next_offset }`, newest first, `limit` default 20 / max 50, `offset` paging. `super_admin` sees everything; `tools/list` only contains the tools your role may use.

| Tool | Purpose | Roles (besides super_admin) |
| --- | --- | --- |
| `find_users` | Search by name / phone / email / uuid / `BK-xx-######` id, optional role | all staff |
| `get_user` | User + customer/rider/merchant/agent profile summaries, vehicle, stores, shops | all staff |
| `list_orders`, `get_order` | Orders (status, type, customer, rider, store, dates); detail has items, trip | ops, support, commerce, finance |
| `list_trips`, `get_trip` | Rider trips | ops, support, finance |
| `list_transactions`, `get_transaction` | Blink Cash deposits/withdrawals | finance, ops |
| `get_wallet` | Rider wallet, agent dues, merchant dues payments | finance, ops |
| `list_stores`, `get_store` | Merchant stores + review state | ops, commerce |
| `list_support_conversations`, `get_support_conversation` | Support desk (newest 100 messages) | support, ops |
| `ops_summary` | Counts for a date range (default today, Africa/Algiers) | ops, finance |
| `server_info` | Version, uptime, node, active AI provider (no keys) | all staff |

**Finance & Blink Cash** (`src/mcp/tools/finance.ts`)

| Tool | Purpose | Roles (besides super_admin) |
| --- | --- | --- |
| `get_wallet_ledger` | A user's ledger wallet (balance, held, frozen) + entries | finance, ops |
| `list_cash_reviews` | Electronic deposits/withdrawals waiting for staff (masked payout, `has_receipt`) | finance, ops |
| `get_agent_dues`, `list_agent_dues` | One agent's dues + credit limit/capacity; agents ranked by dues | finance, ops |
| `list_dues_payments` | Agent or merchant dues payments, recorded/confirmed by | finance, ops |
| `get_blink_cash_config` | Limits, expiry, electronic/PIN flags, current Pricing fee rates, active offers | finance, ops |
| `list_finance_audit` | `finance_audit_events` | finance |
| `cash_flow_summary` | Deposits/withdrawals by status + method, fee split, reversals for a range | finance, ops |

**Commerce, catalog & pricing** (`src/mcp/tools/commerce.ts`)

| Tool | Purpose | Roles (besides super_admin) |
| --- | --- | --- |
| `list_store_products` | Products by store / search, price, stock, review status | commerce, ops |
| `catalog_review_queue` | Pending products, price suggestions, stores, packs, documents (no URLs) | commerce, ops |
| `list_price_changes` | Product price history (old → new, source, who) | commerce, ops, finance |
| `list_packs` | Packs with computed price and status | commerce, ops |
| `get_pricing_config`, `simulate_price` | Pricing catalog + overrides; fee breakdown for a hypothetical case | commerce, ops, finance |
| `list_promotions`, `list_coupons` | Promotions with availability + stats; coupons with status | commerce, ops |
| `search_library_products` | Scraped library catalog | commerce, ops |

**Field ops & metrics** (`src/mcp/tools/field-ops.ts`) — never exact rider coordinates

| Tool | Purpose | Roles (besides super_admin) |
| --- | --- | --- |
| `list_riders`, `rider_verification_queue` | Riders with status/availability; pending/rejected documents (no files) | ops, hr |
| `get_rider_stats` | One rider over a range: trips, payouts, penalties, rating, declines, wallet | ops |
| `list_agents` | Agents with shops, document status, 30-day operations, dues | ops, hr |
| `live_ops_snapshot` | Searching/stuck orders, active orders, riders online, pending cash, waiting chats | ops, support |
| `metrics_timeseries` | Daily orders, GMV, trips, new users, Blink Cash volume (≤ 92 days) | ops |
| `top_performers`, `demand_summary` | Top stores/riders/agents; demand by hour and wilaya, unmet, time to assign | ops |

**Support, comms & audit** (`src/mcp/tools/platform.ts`)

| Tool | Purpose | Roles (besides super_admin) |
| --- | --- | --- |
| `search_help_center` | RAG search of published help-center articles | all staff |
| `kb_index_status` | Support KB index health | support |
| `support_desk_summary` | Conversations by status, escalations, SLA breaches, CSAT, per agent | support, ops |
| `list_broadcasts` | Scheduled notifications or news posts | support, ops |
| `list_account_deletion_requests` | Deletion requests (name only) | support, hr, ops |
| `referral_stats` | Codes applied, rewards, top referrers | ops, commerce |
| `my_staff_notifications` | The caller's own inbox, only the kinds their role sees in the dashboard | all staff |
| `staff_activity_audit` | Staff MCP/assistant tool calls and access changes | super_admin only |
| `list_alerts` | Alert rules + recent events | ops |

**POS, Flexy & merchant wallet** (`src/mcp/tools/pos.ts`): no phone numbers, voucher keys/serials or provider payloads

| Tool | Purpose | Roles (besides super_admin) | R/W |
| --- | --- | --- | --- |
| `list_pos_stores` | Stores with POS set up: owner, active till staff by role, last till activity, 30-day POS sales | ops, finance, commerce | R |
| `list_pos_sales`, `get_pos_sale` | POS sales (store, status, payment type, dates) with range totals; one sale with lines, till staff, cancel/refund | ops, finance, commerce | R |
| `list_flexy_orders`, `get_flexy_order` | Flexy top-up/voucher orders with totals + failure rate; one order with provider status, `can_refresh` | ops, finance, commerce | R |
| `list_merchant_wallets`, `get_merchant_wallet` | Merchant Flexy wallets by balance; one wallet's ledger + last online top-ups | finance, ops, commerce | R |
| `pos_flexy_summary` | POS sales/cancels/refunds, Flexy by status/kind/operator, margin, online funding for a range | ops, finance, commerce | R |
| `refresh_flexy_order` | Re-ask Chargily Pro about a pending/unknown order and settle it (failed → wallet refund) | finance | W |
| `adjust_merchant_wallet` | Signed DZD credit/debit (finance limit, no negative; super_admin unlimited) + finance audit | finance | W |

**Finance actions & online payments** (`src/mcp/tools/finance-actions.ts`, logic in `src/lib/blink-cash-staff-actions.ts`)

| Tool | Purpose | Roles (besides super_admin) | R/W |
| --- | --- | --- | --- |
| `list_payments`, `get_payment` | Online card payments (Chargily, Stripe, Satim); one payment + gateway event types (no payloads/links) | finance | R |
| `list_cash_offers` | Blink Cash deposit offers (active + archived) with usage | finance | R |
| `approve_cash_review`, `reject_cash_review` | Approve (needs transfer reference) / reject an electronic deposit or withdrawal in review | finance | W |
| `cancel_cash_transaction`, `reverse_cash_transaction` | Cancel a stuck pending/review transaction; reverse a completed one | finance | W |
| `adjust_rider_wallet`, `freeze_rider_wallet`, `unfreeze_rider_wallet` | Rider ledger wallet adjustment (limits as the route) and freeze/unfreeze | finance | W |
| `set_cash_offer_active` | Turn a deposit offer on/off (off = archive) | finance | W |
| `record_dues_payment`, `confirm_dues_payment`, `reject_dues_payment` | Agent/merchant dues: record cash received; confirm/reject a pending in-app payment | finance | W |
| `sync_payment` | Re-check an unpaid online payment with the gateway; a late card payment is credited | finance | W |

**Catalog, stores & promotions** (`src/mcp/tools/catalog-actions.ts`, logic in `src/lib/staff-catalog-actions.ts`, `staff-promotion-actions.ts`)

| Tool | Purpose | Roles (besides super_admin) | R/W |
| --- | --- | --- | --- |
| `list_private_stores`, `get_store_access` | Private stores with member/pending/blocked counts and invite status (never the code); one store's members/requests | commerce, ops | R |
| `list_library_categories`, `list_library_sources`, `find_library_matches` | Library categories with counts; provenance per source; library matches for a merchant product | commerce, ops | R |
| `review_catalog_item` | Approve/reject a pending product, price suggestion or pack (reject needs a note) | commerce | W |
| `review_store`, `review_store_document` | Approve/reject/deactivate a store; verify/reject one store document | ops, hr | W |
| `delete_pack` | Permanently delete a pack (owner notified) | commerce | W |
| `promote_product_to_library` | Add an approved merchant product to the library, or link it to an existing one | commerce | W |
| `set_promotion_state`, `revoke_coupon` | Pause/resume/archive/unarchive a promotion; revoke an unused coupon | commerce | W |

**Zone pricing & vehicle classes** (`src/mcp/tools/pricing-admin.ts`, logic in `src/lib/pricing/admin-writes.ts`): polygons are edited in the dashboard only

| Tool | Purpose | Roles (besides super_admin) | R/W |
| --- | --- | --- | --- |
| `list_pricing_zones`, `lookup_pricing_zone` | Zone summaries (tier, area, vertices, bbox; no raw polygons); which wilaya/zone/tier a point is in | commerce, ops, finance | R |
| `list_vehicle_classes`, `get_fare_config`, `list_pricing_overrides` | Classes with rider counts; fare formula + per-class legs at a point/zone/tier; overrides by scope | commerce, ops, finance | R |
| `simulate_fare` | Zone/class-aware ride or courier fare with step breakdown (same maths as the quote endpoints) | commerce, ops, finance | R |
| `update_pricing_default`, `update_pricing_override`, `archive_pricing_override` | Change a default / an override, or end an override; preview shows a sample fare before → after | finance | W |
| `update_pricing_zone`, `archive_pricing_zone` | Change a zone's tier/name/priority/note; retire a zone (blocked while overrides target it) | finance | W |
| `update_vehicle_class` | Enable/disable a class or change names, services, exclusive, sort order | finance | W |

**Riders, agents, support desk & accounts** (`src/mcp/tools/people-actions.ts`)

| Tool | Purpose | Roles (besides super_admin) | R/W |
| --- | --- | --- | --- |
| `list_email_threads` | Support email inbox threads (no addresses or bodies) | support | R |
| `review_rider_document`, `request_rider_verification` | Verify/reject one rider document (stale-file guard); ask for re-upload. Non-approved riders go offline | ops, hr | W |
| `review_agent_document`, `review_agent_shop` | Verify/reject an agent's register scan; approve/reject an agent shop | ops, hr | W |
| `assign_support_conversation`, `resolve_support_conversation`, `reply_support_conversation` | Claim, close, or reply to a support thread as yourself (reply pushes to the user) | support | W |
| `cancel_account_deletion` | Cancel a pending deletion request (merchant stores restored) | ops, hr, support | W |
| `send_notification_sms` | SMS an existing notification's recipients; dry-run shows text, counts, SMS parts | ops | W |

**App text, AI logs & staff access** (`src/mcp/tools/platform-admin.ts`)

| Tool | Purpose | Roles (besides super_admin) | R/W |
| --- | --- | --- | --- |
| `search_app_text`, `list_app_text_changes`, `list_app_text_releases` | App text catalog search; unpublished changes (live vs draft); releases | super_admin only | R |
| `set_app_text_draft`, `discard_app_text_draft` | Save/clear one key+language draft; delete one draft | super_admin only | W |
| `publish_app_text`, `restore_app_text_release` | Publish all drafts (live for every app user); roll back to an older release (discards drafts) | super_admin only | W |
| `ai_usage_summary`, `list_ai_log_events` | AI calls/errors/tokens/latency by day/feature/model; recent calls, text redacted to 300 chars. In-memory buffer, this instance only | super_admin only | R |
| `list_staff_auth_events`, `staff_mfa_status` | Staff security trail; MFA/passkey status derived from it | super_admin only | R |
| `set_alert_rule_enabled` | Enable/disable an alert rule | super_admin only | W |
| `list_mcp_tokens`, `revoke_mcp_token` | MCP tokens (never the hash); revoke one: own tokens only unless super_admin, never the one in use | all staff | R / W |
| `list_deep_links` | Managed deep links with clicks and expiry | support | R |

## Write tools

Built with `defineWriteTool` (`src/mcp/registry.ts`). Every write tool:

- is a **dry run unless `confirm: true`**: the first call returns `{ dry_run: true, current, would, side_effects, confirm_token }` and changes nothing. Clients should show that to the person and only confirm after they agree;
- applies only with **`confirm: true` + that `confirm_token`**. The token is a hash of the tool, the caller, the arguments (minus `reason`) and the full preview; on confirm the server re-runs the preview and refuses if anything moved since the dry run (someone else's edit, a re-uploaded document, a new draft, different arguments). The fresh preview is handed to `apply` as its compare-and-set guard;
- requires a **`reason`** (3–240 chars), stored with the call in `staff_mcp_audit`. `reason`, `confirm` and `confirm_token` are reserved: a tool's own text (e.g. a merchant-facing rejection) uses another name such as `rejection_reason` or `note`;
- runs the **same lib function as the dashboard/admin route** (the route handlers now call these too), so validation, ledger/audit rows, notifications and cache invalidation are identical;
- re-validates on apply (state may have moved since the preview) and acts as the calling staff member;
- is annotated `readOnlyHint: false` (+ `destructiveHint` for money, rejections, deletes, publishing);
- counts against a separate budget of **10 applied writes per minute** per token and server instance (~20 across both Render instances), and its audit row is written synchronously;
- in the **dashboard assistant** can only be *proposed*: see [Dashboard assistant](#dashboard-assistant).

**Kill switch:** set `MCP_WRITES=off` on the server to hide every write tool; reads keep working.

Not exposed on purpose: granting/changing staff roles, creating MCP tokens, PINs/OTPs/secrets, wiping accounts, zone polygon edits, creating packs/promotions/overrides (form-heavy; done in the dashboard).

Descriptions are kept ≤ 300 chars (enforced by `src/lib/assistant.test.ts`): every tool the caller's role may use is sent to the assistant model on each call.

## Security model

- **Curated.** No raw SQL. Every query uses an explicit column allowlist. Writes only through the dry-run/confirm tools above.
- **Never returned:** PIN hashes, tokens/secrets, device tokens, AI provider keys, `staff_mcp_tokens.token_hash`, OTP data, QR pending references, document file URLs. Bank RIB is masked to the last 4 digits. Phone/email are only returned by the user-lookup tools (`find_users`, `get_user`); phone keys are stripped from order courier/ride JSON.
- **Auth:** `Authorization: Bearer blk_mcp_...` is hashed and matched to an unrevoked, unexpired `staff_mcp_tokens` row; the owner's `users.staff_role` is read on **every request**, so clearing someone's staff role cuts access immediately. A normal Supabase staff JWT is also accepted. Failures return `401` with a JSON-RPC error body.
- **Audit:** every tool call inserts one `staff_mcp_audit` row (tool, truncated args, ok/error, row count, duration), fire-and-forget. `last_used_at` is updated at most once a minute per token.
- **Rate limit:** 120 tool calls per minute per token (in-memory, per instance).
- **Revocation:** set `revoked_at` on the token (dashboard) or remove the owner's staff role.

Migration: `supabase/migrations/20261019210000_staff_mcp_tokens.sql` (apply with `npm run db:push`).

## Dashboard assistant

The dashboard chat (`/assistant/*`, `src/lib/assistant.ts`) runs the same role-filtered tools as the logged-in staff member. Read tools run as soon as the model calls them. Write tools work differently (`src/lib/assistant-actions.ts`):

- The model sees write tools **without** `confirm`/`confirm_token`, and each one's description says it **PROPOSES** a change. Every call is forced to a dry run, whatever arguments the model sends.
- The dry run becomes a **proposal** stored in that tool-result row (`{"proposal": {status, tool, args, reason, preview, confirm_token, ...}, "note"}`). The chat streams it as an SSE `action` event, and `GET /threads/:id/messages` returns it as `actions` on the answer. The client never receives the `confirm_token`.
- `POST /assistant/threads/:id/actions/:callId {decision: "confirm"|"cancel"}` decides a proposal. It works only on the caller's own thread, only while the proposal is `pending`, and claims the row with a compare-and-set so two confirms apply once. Confirming also re-checks `MCP_WRITES` and the caller's role, and is limited to 10 applies per minute per instance. It then applies through `defineWriteTool`'s token check, so if the data changed since the preview the proposal is marked `failed` and nothing is applied. Applied confirms are audited (`source: "assistant"`).
- The row is updated in place (`applied` / `failed` / `cancelled`, with the result or error), so on later turns the model reads what actually happened.
- At most 10 proposals per answer. `MCP_WRITES=off` hides write tools from the assistant too and refuses confirms.
