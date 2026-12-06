// POS "zakat" endpoints — mounted at /pos/zakat (routes/pos/index.ts). Owner / manager.
// Zakat on trade: the store's figures (stock, customer debts, supplier debts, wallet)
// prefill a calculator; a saved calculation per zakat date; payments the merchant
// records (Blink never moves the money). Rules: src/lib/pos-zakat.ts.
import { merchantBalance } from "../../../lib/flexy-orders";
import {
  computeZakat,
  daysBetween,
  defaultGoldPrice,
  DEFAULT_GOLD_PRICE_SOURCE,
  NISAB_GOLD_GRAMS,
  nextHawl,
  round2,
  todayAlgiers,
  ZAKAT_RATES,
} from "../../../lib/pos-zakat";
import { createOnce, IDEMPOTENCY_CONFLICT, idempotencyKey } from "../../../lib/pos-idempotency";
import { trustedIdempotencyHeader } from "../../../lib/pos-replay-trust";
import { supabaseAdmin } from "../../../lib/supabase";
import { getPos, requirePosRole } from "../../../middleware/pos-auth";
import { bearer, createRoute, errorResponses, IdParam, json, OkSchema, router } from "../../../openapi";
import {
  PosZakatAssessmentResponse,
  PosZakatOverview,
  PosZakatPaymentResponse,
  PosZakatSettingsResponse,
  posZakatAssessmentBody,
  posZakatPaymentBody,
  posZakatSettingsBody,
} from "../../../validators/pos-zakat";

const app = router();

const SETTINGS_COLS = "hawl_date, calendar, valuation, gold_price, include_receivables, deduct_supplier_debts";
type Settings = {
  hawl_date: string | null;
  calendar: "hijri" | "gregorian";
  valuation: "cost" | "retail";
  gold_price: number | null;
  include_receivables: boolean;
  deduct_supplier_debts: boolean;
};
const DEFAULT_SETTINGS: Settings = {
  hawl_date: null,
  calendar: "hijri",
  valuation: "cost",
  gold_price: null,
  include_receivables: true,
  deduct_supplier_debts: true,
};
const PAYMENT_COLS = "id, assessment_id, amount, paid_at, channel, recipient, note, created_at";
const ASSESSMENT_COLS =
  "id, hawl_date, calendar, valuation, inventory_value, cash, wallet, receivables, other_assets, debts, gold_price, nisab, zakatable_assets, net_wealth, rate, zakat_due, note, created_at, updated_at";

async function loadSettings(storeId: string): Promise<Settings> {
  const { data } = await supabaseAdmin.from("pos_zakat_settings").select(SETTINGS_COLS).eq("store_id", storeId).maybeSingle();
  return data ? ({ ...DEFAULT_SETTINGS, ...data } as Settings) : { ...DEFAULT_SETTINGS };
}

async function saveSettings(storeId: string, patch: Partial<Settings>) {
  return supabaseAdmin
    .from("pos_zakat_settings")
    .upsert({ store_id: storeId, ...patch, updated_at: new Date().toISOString() }, { onConflict: "store_id" })
    .select(SETTINGS_COLS)
    .single();
}

// ─── GET /pos/zakat ──────────────────────────────────────────────────
app.openapi(
  createRoute({
    method: "get",
    path: "/",
    operationId: "posZakatOverview",
    tags: ["pos"],
    security: bearer,
    middleware: [requirePosRole("manager")] as const,
    responses: { 200: json(PosZakatOverview), 400: errorResponses[400], 401: errorResponses[401], 403: errorResponses[403] },
  }),
  async (c) => {
    const { storeId } = getPos(c);
    const userId = c.get("userId");
    const [settings, figuresRes, wallet, assessmentsRes, paymentsRes] = await Promise.all([
      loadSettings(storeId),
      supabaseAdmin.rpc("pos_zakat_figures", { p_store_id: storeId }),
      merchantBalance(userId).catch(() => ({ balance: 0 })),
      supabaseAdmin.from("pos_zakat_assessments").select(ASSESSMENT_COLS).eq("store_id", storeId).order("hawl_date", { ascending: false }).limit(50),
      supabaseAdmin.from("pos_zakat_payments").select(PAYMENT_COLS).eq("store_id", storeId).order("paid_at", { ascending: false }).limit(500),
    ]);
    const err = figuresRes.error ?? assessmentsRes.error ?? paymentsRes.error;
    if (err) return c.json({ error: err.message }, 400);

    const f = (figuresRes.data ?? {}) as Record<string, number>;
    const payments = paymentsRes.data ?? [];
    const paidBy = new Map<string, number>();
    for (const p of payments) if (p.assessment_id) paidBy.set(p.assessment_id, round2((paidBy.get(p.assessment_id) ?? 0) + Number(p.amount)));
    const today = todayAlgiers();

    return c.json(
      {
        today,
        settings: settings as any,
        defaults: {
          gold_price: defaultGoldPrice(),
          gold_price_source: DEFAULT_GOLD_PRICE_SOURCE,
          nisab_grams: NISAB_GOLD_GRAMS,
          rates: ZAKAT_RATES,
        },
        figures: {
          inventory_cost: Number(f.inventory_cost ?? 0),
          inventory_retail: Number(f.inventory_retail ?? 0),
          products_in_stock: Number(f.products_in_stock ?? 0),
          products_missing_cost: Number(f.products_missing_cost ?? 0),
          receivables: Number(f.receivables ?? 0),
          customers_owing: Number(f.customers_owing ?? 0),
          supplier_debts: Number(f.supplier_debts ?? 0),
          suppliers_owed: Number(f.suppliers_owed ?? 0),
          wallet: Math.max(0, Number(wallet.balance ?? 0)),
        },
        days_left: settings.hawl_date ? daysBetween(today, settings.hawl_date) : null,
        assessments: (assessmentsRes.data ?? []).map((a: any) => ({ ...a, paid: paidBy.get(a.id) ?? 0 })),
        payments: payments as any[],
      },
      200
    );
  }
);

// ─── PUT /pos/zakat/settings ─────────────────────────────────────────
app.openapi(
  createRoute({
    method: "put",
    path: "/settings",
    operationId: "posZakatSaveSettings",
    tags: ["pos"],
    security: bearer,
    middleware: [requirePosRole("manager")] as const,
    request: { body: { ...json(posZakatSettingsBody), required: true } },
    responses: { 200: json(PosZakatSettingsResponse), 400: errorResponses[400], 401: errorResponses[401], 403: errorResponses[403] },
  }),
  async (c) => {
    const body = c.req.valid("json");
    const patch: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(body)) if (v !== undefined) patch[k] = k === "gold_price" && v !== null ? round2(v as number) : v;
    const { data, error } = await saveSettings(getPos(c).storeId, patch as any);
    if (error || !data) return c.json({ error: error?.message ?? "Could not save zakat settings." }, 400);
    return c.json({ settings: { ...DEFAULT_SETTINGS, ...data } as any }, 200);
  }
);

// ─── POST /pos/zakat/assessments ─────────────────────────────────────
app.openapi(
  createRoute({
    method: "post",
    path: "/assessments",
    operationId: "posZakatSaveAssessment",
    tags: ["pos"],
    security: bearer,
    middleware: [requirePosRole("manager")] as const,
    request: { body: { ...json(posZakatAssessmentBody), required: true } },
    responses: { 201: json(PosZakatAssessmentResponse, "Saved (one per zakat date: saving again replaces it)"), 400: errorResponses[400], 401: errorResponses[401], 403: errorResponses[403] },
  }),
  async (c) => {
    const { storeId, staff } = getPos(c);
    const body = c.req.valid("json");
    const money = {
      inventory_value: round2(body.inventory_value),
      cash: round2(body.cash),
      wallet: round2(body.wallet),
      receivables: round2(body.receivables),
      other_assets: round2(body.other_assets),
      debts: round2(body.debts),
      gold_price: round2(body.gold_price),
    };
    // The server's numbers are the record, whatever the client previewed.
    const r = computeZakat({ ...money, calendar: body.calendar });
    const { data, error } = await supabaseAdmin
      .from("pos_zakat_assessments")
      .upsert(
        {
          store_id: storeId,
          hawl_date: body.hawl_date,
          calendar: body.calendar,
          valuation: body.valuation,
          ...money,
          nisab: r.nisab,
          zakatable_assets: r.zakatable_assets,
          net_wealth: r.net_wealth,
          rate: r.rate,
          zakat_due: r.zakat_due,
          note: body.note || null,
          staff_id: staff?.id ?? null,
          actor_user_id: c.get("userId"),
          updated_at: new Date().toISOString(),
        },
        { onConflict: "store_id,hawl_date" }
      )
      .select(ASSESSMENT_COLS)
      .single();
    if (error || !data) return c.json({ error: error?.message ?? "Could not save the calculation." }, 400);

    // Saving the current year (or a missing date) moves the store to its next zakat date.
    let settings = await loadSettings(storeId);
    if (!settings.hawl_date || body.hawl_date >= settings.hawl_date) {
      const res = await saveSettings(storeId, {
        hawl_date: nextHawl(body.hawl_date, body.calendar),
        calendar: body.calendar,
        valuation: body.valuation,
      });
      if (res.data) settings = { ...DEFAULT_SETTINGS, ...res.data } as Settings;
    }

    const { data: paidRows } = await supabaseAdmin.from("pos_zakat_payments").select("amount").eq("store_id", storeId).eq("assessment_id", data.id);
    const paid = round2((paidRows ?? []).reduce((s, p) => s + Number(p.amount), 0));
    return c.json({ assessment: { ...(data as any), paid }, settings: settings as any }, 201);
  }
);

// ─── DELETE /pos/zakat/assessments/{id} ──────────────────────────────
app.openapi(
  createRoute({
    method: "delete",
    path: "/assessments/{id}",
    operationId: "posZakatDeleteAssessment",
    tags: ["pos"],
    security: bearer,
    middleware: [requirePosRole("manager")] as const,
    request: { params: IdParam },
    responses: { 200: json(OkSchema, "Deleted; the zakat date moves back if saving this year had moved it on"), 401: errorResponses[401], 403: errorResponses[403], 404: errorResponses[404] },
  }),
  async (c) => {
    const { storeId } = getPos(c);
    const { data, error } = await supabaseAdmin
      .from("pos_zakat_assessments")
      .delete()
      .eq("id", c.req.valid("param").id)
      .eq("store_id", storeId)
      .select("hawl_date, calendar");
    if (error || !data?.length) return c.json({ error: "Calculation not found." }, 404);
    // Saving this year moved the zakat date on; deleting it moves it back.
    const [gone] = data as { hawl_date: string; calendar: "hijri" | "gregorian" }[];
    const settings = await loadSettings(storeId);
    if (settings.hawl_date && settings.hawl_date === nextHawl(gone.hawl_date, gone.calendar)) {
      await saveSettings(storeId, { hawl_date: gone.hawl_date });
    }
    return c.json({ success: true }, 200);
  }
);

// ─── POST /pos/zakat/payments ────────────────────────────────────────
app.openapi(
  createRoute({
    method: "post",
    path: "/payments",
    operationId: "posZakatRecordPayment",
    tags: ["pos"],
    security: bearer,
    middleware: [requirePosRole("manager")] as const,
    request: { body: { ...json(posZakatPaymentBody), required: true } },
    responses: { 201: json(PosZakatPaymentResponse, "Recorded (Blink does not move the money)"), 400: errorResponses[400], 401: errorResponses[401], 403: errorResponses[403] },
  }),
  async (c) => {
    const { storeId, staff } = getPos(c);
    const body = c.req.valid("json");
    let assessmentMissing = false;
    // A replayed offline call carries its op id as Idempotency-Key and is recorded once: the key becomes the row's id.
    const out = await createOnce({
      key: idempotencyKey(trustedIdempotencyHeader(c)),
      exists: async (id) => {
        const { data } = await supabaseAdmin.from("pos_zakat_payments").select("store_id").eq("id", id).maybeSingle();
        return data ? (data.store_id === storeId ? "mine" : "other") : null;
      },
      load: async (id) => (await supabaseAdmin.from("pos_zakat_payments").select(PAYMENT_COLS).eq("id", id).eq("store_id", storeId).maybeSingle()).data,
      insert: async (id) => {
        // Checked only when a row is really about to be written: a replay after the assessment was deleted still finds its payment above.
        if (body.assessment_id) {
          const { data: a } = await supabaseAdmin.from("pos_zakat_assessments").select("id").eq("id", body.assessment_id).eq("store_id", storeId).maybeSingle();
          if (!a) {
            assessmentMissing = true;
            return { data: null, error: { message: "Zakat year not found." } };
          }
        }
        return supabaseAdmin
          .from("pos_zakat_payments")
          .insert({
            ...(id ? { id } : {}),
            store_id: storeId,
            assessment_id: body.assessment_id ?? null,
            amount: round2(body.amount),
            paid_at: new Date(body.paid_at).toISOString(),
            channel: body.channel,
            recipient: body.recipient || null,
            note: body.note || null,
            staff_id: staff?.id ?? null,
            actor_user_id: c.get("userId"),
          })
          .select(PAYMENT_COLS)
          .single();
      },
    });
    if (out.kind === "error" && assessmentMissing) return c.json({ error: "Zakat year not found.", code: "assessment_not_found" }, 400);
    if (out.kind === "conflict") return c.json(IDEMPOTENCY_CONFLICT, 409 as any);
    if (out.kind === "error") return c.json({ error: out.message || "Could not record the payment." }, 400);
    const data = out.data;
    return c.json({ payment: data as any }, 201);
  }
);

// ─── DELETE /pos/zakat/payments/{id} ─────────────────────────────────
app.openapi(
  createRoute({
    method: "delete",
    path: "/payments/{id}",
    operationId: "posZakatDeletePayment",
    tags: ["pos"],
    security: bearer,
    middleware: [requirePosRole("manager")] as const,
    request: { params: IdParam },
    responses: { 200: json(OkSchema), 401: errorResponses[401], 403: errorResponses[403], 404: errorResponses[404] },
  }),
  async (c) => {
    const { data, error } = await supabaseAdmin
      .from("pos_zakat_payments")
      .delete()
      .eq("id", c.req.valid("param").id)
      .eq("store_id", getPos(c).storeId)
      .select("id");
    if (error || !data?.length) return c.json({ error: "Payment not found." }, 404);
    return c.json({ success: true }, 200);
  }
);

export default app;
