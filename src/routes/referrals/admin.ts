// Staff console for the referral programme (tagged admin-* so orval skips it):
// settings, a searchable list with abuse flags, and hold / release / cancel.
// Roles: commerce_admin (super_admin implied).
import { completeReleasedReferral } from "../../lib/referrals";
import {
  clearReferralSettingsCache,
  isMissingRelation,
  resolveReferralSettings,
} from "../../lib/referral-settings";
import { computeReferralFlags, type ReferralFlag } from "../../lib/referral-flags";
import { supabaseAdmin } from "../../lib/supabase";
import { requireStaffRole } from "../../middleware/staff-roles";
import { bearer, createRoute, errorResponses, IdParam, json, router } from "../../openapi";
import {
  AdminReferralListResponse,
  AdminReferralResponse,
  ReferralSettingsResponse,
  listAdminReferralsSchema,
  referralActionSchema,
  updateReferralSettingsSchema,
} from "../../validators/referrals";

/** Completed referrals and what they paid, read in pages (PostgREST caps a page at 1000 rows). */
async function completedTotals() {
  const PAGE = 1000;
  let count = 0;
  let reward = 0;
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await supabaseAdmin
      .from("referrals")
      .select("id, reward_amount")
      .eq("status", "completed")
      .order("id")
      .range(from, from + PAGE - 1);
    if (error) throw new Error(`[referrals-admin] totals failed: ${error.message}`);
    const rows = data ?? [];
    count += rows.length;
    for (const r of rows) reward += Number(r.reward_amount ?? 0);
    if (rows.length < PAGE) return { count, reward };
  }
}

const app = router();
type Row = Record<string, any>;

const staff = requireStaffRole("commerce_admin");
const security = bearer;
const commonErrors = { 401: errorResponses[401], 403: errorResponses[403] };
const pending503 = json(errorResponses[400].content["application/json"].schema, "Migration not applied yet");

/** Rows read for the flag filter / flagged_open summary (newest first). */
const SCAN_LIMIT = 1000;
const CHUNK = 50;

async function inChunks<T>(ids: string[], fn: (chunk: string[]) => Promise<T[]>): Promise<T[]> {
  const out: T[] = [];
  const unique = [...new Set(ids.filter(Boolean))];
  for (let i = 0; i < unique.length; i += CHUNK) out.push(...(await fn(unique.slice(i, i + CHUNK))));
  return out;
}

const fullName = (u: Row | undefined) => [u?.first_name, u?.last_name].filter(Boolean).join(" ").trim();

/** Referral rows to the admin shape, with abuse flags. */
async function toAdminReferrals(rows: Row[]) {
  if (!rows.length) return [];
  const referrerIds = rows.map((r) => r.referrer_id as string);
  const userIds = [...referrerIds, ...rows.map((r) => r.referred_id as string).filter(Boolean)];

  const [users, addresses, siblings] = await Promise.all([
    inChunks(userIds, async (ids) => {
      const { data } = await supabaseAdmin.from("users").select("id, first_name, last_name, phone_number").in("id", ids);
      return (data ?? []) as Row[];
    }),
    inChunks(userIds, async (ids) => {
      const { data } = await supabaseAdmin
        .from("addresses")
        .select("user_id, address, latitude, longitude")
        .in("user_id", ids);
      return (data ?? []) as Row[];
    }),
    inChunks(referrerIds, async (ids) => {
      const { data } = await supabaseAdmin.from("referrals").select("referrer_id, created_at").in("referrer_id", ids);
      return (data ?? []) as Row[];
    }),
  ]);

  const userBy = new Map(users.map((u) => [u.id as string, u]));
  const addrBy = new Map<string, Row[]>();
  for (const a of addresses) addrBy.set(a.user_id, [...(addrBy.get(a.user_id) ?? []), a]);
  const timesBy = new Map<string, string[]>();
  for (const s of siblings) timesBy.set(s.referrer_id, [...(timesBy.get(s.referrer_id) ?? []), s.created_at]);

  return rows.map((r) => {
    const referrer = userBy.get(r.referrer_id);
    const friend = r.referred_id ? userBy.get(r.referred_id) : undefined;
    const flags: ReferralFlag[] = computeReferralFlags({
      createdAt: r.created_at,
      referrer: referrer ?? null,
      friend: friend ?? null,
      referrerAddresses: addrBy.get(r.referrer_id) ?? [],
      friendAddresses: r.referred_id ? (addrBy.get(r.referred_id) ?? []) : [],
      referrerCreatedAts: timesBy.get(r.referrer_id) ?? [],
    });
    return {
      id: r.id as string,
      referrer: { id: r.referrer_id as string, name: fullName(referrer) || "Unknown", phone: (referrer?.phone_number as string) ?? null },
      friend: r.referred_id
        ? {
            id: r.referred_id as string,
            name: fullName(friend) || (r.friend_name as string) || "Unknown",
            phone: (friend?.phone_number as string) ?? null,
          }
        : null,
      code: r.referral_code as string,
      status: r.status as "pending" | "held" | "completed" | "cancelled",
      reward_amount: Number(r.reward_amount ?? 0),
      discount_amount: Number(r.discount_amount ?? 0),
      flags,
      created_at: r.created_at as string,
      completed_at: (r.completed_at as string) ?? null,
      order_id: (r.order_id as string) ?? null,
      status_reason: (r.status_reason as string) ?? null,
    };
  });
}

const settingsOut = (row: Row | null | undefined) => ({
  ...resolveReferralSettings(row),
  updated_by: (row?.updated_by as string) ?? null,
  updated_at: (row?.updated_at as string) ?? null,
});

// ─── GET /referrals/admin/settings ───────────────────────────────────
app.openapi(
  createRoute({
    method: "get",
    path: "/admin/settings",
    operationId: "getReferralSettings",
    tags: ["admin-referrals"],
    security,
    middleware: [staff] as const,
    responses: { 200: json(ReferralSettingsResponse), ...commonErrors },
  }),
  async (c) => {
    const { data, error } = await supabaseAdmin.from("referral_settings").select("*").eq("id", true).maybeSingle();
    // Table not there yet: report the defaults the app is using.
    if (error && !isMissingRelation(error)) console.error("[referrals] settings read failed", error.message);
    return c.json({ settings: settingsOut(error ? null : data) }, 200);
  }
);

// ─── PUT /referrals/admin/settings ───────────────────────────────────
app.openapi(
  createRoute({
    method: "put",
    path: "/admin/settings",
    operationId: "updateReferralSettings",
    tags: ["admin-referrals"],
    security,
    middleware: [staff] as const,
    request: { body: { ...json(updateReferralSettingsSchema), required: true } },
    responses: {
      200: json(ReferralSettingsResponse),
      400: errorResponses[400],
      503: pending503,
      ...commonErrors,
    },
  }),
  async (c) => {
    const body = c.req.valid("json");
    const { data, error } = await supabaseAdmin
      .from("referral_settings")
      .upsert(
        { id: true, ...body, updated_by: c.get("user").id, updated_at: new Date().toISOString() },
        { onConflict: "id" }
      )
      .select("*")
      .single();
    if (error) {
      if (isMissingRelation(error)) {
        return c.json({ error: "Referral settings need the growth_admin migration.", code: "migration_pending" }, 503);
      }
      return c.json({ error: error.message }, 400);
    }
    clearReferralSettingsCache();
    return c.json({ settings: settingsOut(data) }, 200);
  }
);

// ─── GET /referrals/admin ────────────────────────────────────────────
const safe = (q: string) => q.replace(/[,()%*"\\]/g, " ").trim();

app.openapi(
  createRoute({
    method: "get",
    path: "/admin",
    operationId: "listAdminReferrals",
    tags: ["admin-referrals"],
    security,
    middleware: [staff] as const,
    request: { query: listAdminReferralsSchema },
    responses: { 200: json(AdminReferralListResponse), 400: errorResponses[400], ...commonErrors },
  }),
  async (c) => {
    const { status, flag, q, page, limit } = c.req.valid("query");
    const offset = (page - 1) * limit;

    // Search: code, friend name, and the referrer / friend account (name or phone).
    let search: string | null = null;
    const term = q ? safe(q) : "";
    if (term) {
      const { data: people } = await supabaseAdmin
        .from("users")
        .select("id")
        .or(`first_name.ilike.%${term}%,last_name.ilike.%${term}%,phone_number.ilike.%${term}%`)
        .limit(200);
      const ids = (people ?? []).map((p) => p.id as string);
      const parts = [`referral_code.ilike.%${term}%`, `friend_name.ilike.%${term}%`];
      if (ids.length) parts.push(`referrer_id.in.(${ids.join(",")})`, `referred_id.in.(${ids.join(",")})`);
      search = parts.join(",");
    }
    const filtered = () => {
      let qb = supabaseAdmin.from("referrals").select("*", { count: "exact" });
      if (status) qb = qb.eq("status", status);
      if (search) qb = qb.or(search);
      return qb.order("created_at", { ascending: false }).order("id", { ascending: false });
    };

    let rows: Row[];
    let total: number;
    if (flag) {
      // Flags are computed, not stored: scan the newest rows, filter, then page.
      const { data, error } = await filtered().limit(SCAN_LIMIT);
      if (error) return c.json({ error: error.message }, 400);
      const all = (await toAdminReferrals((data ?? []) as Row[])).filter((r) => r.flags.includes(flag));
      total = all.length;
      const pageRows = all.slice(offset, offset + limit);
      rows = pageRows;
    } else {
      const { data, error, count } = await filtered().range(offset, offset + limit - 1);
      if (error?.code === "PGRST103") rows = [];
      else if (error) return c.json({ error: error.message }, 400);
      else rows = (data ?? []) as Row[];
      total = count ?? 0;
    }
    const referrals = flag ? (rows as Awaited<ReturnType<typeof toAdminReferrals>>) : await toAdminReferrals(rows);

    // Summary (whole programme, independent of the filters).
    const weekAgo = new Date(Date.now() - 7 * 86_400_000).toISOString();
    const [totalQ, weekQ, completedQ, openQ] = await Promise.all([
      supabaseAdmin.from("referrals").select("id", { count: "exact", head: true }),
      supabaseAdmin.from("referrals").select("id", { count: "exact", head: true }).gte("created_at", weekAgo),
      completedTotals(),
      supabaseAdmin
        .from("referrals")
        .select("*")
        .in("status", ["pending", "held"])
        .order("created_at", { ascending: false })
        .limit(SCAN_LIMIT),
    ]);
    const openFlagged = (await toAdminReferrals((openQ.data ?? []) as Row[])).filter((r) => r.flags.length > 0);

    return c.json(
      {
        referrals,
        pagination: { page, limit, total },
        summary: {
          total: totalQ.count ?? 0,
          this_week: weekQ.count ?? 0,
          completed: completedQ.count,
          reward_total: completedQ.reward,
          flagged_open: openFlagged.length,
        },
      },
      200
    );
  }
);

// ─── hold / release / cancel ─────────────────────────────────────────
type Action = "hold" | "release" | "cancel";

const conflict = (status: string) =>
  ({ error: `This referral is ${status} and can no longer be changed.`, code: status }) as const;

async function applyAction(action: Action, id: string, reason: string, actorId: string) {
  const { data: current, error: readErr } = await supabaseAdmin.from("referrals").select("*").eq("id", id).maybeSingle();
  if (readErr) return { http: 400 as const, body: { error: readErr.message } };
  if (!current) return { http: 404 as const, body: { error: "Referral not found" } };
  if (current.status === "completed") return { http: 409 as const, body: conflict("completed") };
  if (current.status === "cancelled") return { http: 409 as const, body: conflict("cancelled") };

  const meta = { status_reason: reason, status_changed_by: actorId, status_changed_at: new Date().toISOString() };
  // Every write is conditional on the status we allow it from, so it can't race
  // a completion (which is conditional on `pending`) or another staff action.
  const to = action === "hold" ? "held" : action === "release" ? "pending" : "cancelled";
  const from = action === "release" ? ["held"] : ["pending", "held"];
  let moved = false;
  if (action === "release" && current.status === "pending") {
    moved = false; // already pending: nothing to release
  } else {
    const { data: updated, error } = await supabaseAdmin
      .from("referrals")
      .update({ status: to, ...meta })
      .eq("id", id)
      .in("status", from)
      .select("id");
    if (error) {
      if (isMissingRelation(error)) {
        return {
          http: 503 as const,
          body: { error: "Referral hold and cancel need the growth_admin migration.", code: "migration_pending" },
        };
      }
      return { http: 400 as const, body: { error: error.message } };
    }
    moved = !!updated?.length;
    if (!moved) {
      // Lost a race: report what it is now.
      const { data: now } = await supabaseAdmin.from("referrals").select("status").eq("id", id).maybeSingle();
      if (now?.status === "completed" || now?.status === "cancelled") return { http: 409 as const, body: conflict(now.status) };
    }
  }

  if (moved && action === "cancel" && current.coupon_id) {
    // The friend's welcome coupon, if still unused.
    await supabaseAdmin
      .from("customer_coupons")
      .update({ revoked_at: new Date().toISOString() })
      .eq("id", current.coupon_id)
      .is("used_at", null)
      .is("revoked_at", null);
  }
  if (moved && action === "release" && current.referred_id) {
    // Normal completion path (conditional on `pending`): never double-completes.
    await completeReleasedReferral(current.referred_id).catch((e) =>
      console.error("[referrals] completeReleasedReferral failed", e)
    );
  }

  const { data: fresh } = await supabaseAdmin.from("referrals").select("*").eq("id", id).single();
  const [referral] = await toAdminReferrals([fresh ?? current]);
  return { http: 200 as const, body: { referral } };
}

for (const action of ["hold", "release", "cancel"] as const) {
  app.openapi(
    createRoute({
      method: "post",
      path: `/admin/{id}/${action}`,
      operationId: `${action}Referral`,
      tags: ["admin-referrals"],
      security,
      middleware: [staff] as const,
      request: { params: IdParam, body: { ...json(referralActionSchema), required: true } },
      responses: {
        200: json(AdminReferralResponse),
        400: errorResponses[400],
        404: errorResponses[404],
        409: errorResponses[409],
        503: pending503,
        ...commonErrors,
      },
    }),
    async (c) => {
      const { id } = c.req.valid("param");
      const { reason } = c.req.valid("json");
      const r = await applyAction(action, id, reason, c.get("user").id);
      return c.json(r.body as any, r.http);
    }
  );
}

export default app;
