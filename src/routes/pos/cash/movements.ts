import { isMissingTable, isUniqueViolation, MOVEMENT_COLUMNS, round2, toMovement, type CashMovementRow } from "../../../lib/pos-cash";
import { supabaseAdmin } from "../../../lib/supabase";
import { getPos, requirePosRole } from "../../../middleware/pos-auth";
import { bearer, createRoute, errorResponses, json, router } from "../../../openapi";
import { PosCashError, PosCashMovementResponse, posCashMovementBody } from "../../../validators/pos-cash";
import { actorName, NOT_READY, notReady } from "./shared";

const app = router();

// ─── POST /pos/cash/movements ────────────────────────────────────────
app.openapi(
  createRoute({
    method: "post",
    path: "/movements",
    operationId: "posCreateCashMovement",
    tags: ["pos"],
    security: bearer,
    middleware: [requirePosRole("manager", "cashier")] as const,
    request: { body: { ...json(posCashMovementBody), required: true } },
    responses: {
      200: json(PosCashMovementResponse, "The same movement id again: the stored movement"),
      201: json(PosCashMovementResponse),
      400: errorResponses[400],
      401: errorResponses[401],
      403: errorResponses[403],
      404: json(PosCashError, "session_not_found"),
      409: json(PosCashError, "session_closed"),
      503: json(PosCashError, "not_ready: the cash tables are not created yet"),
    },
  }),
  async (c) => {
    const { storeId, staff } = getPos(c);
    const body = c.req.valid("json");

    const findMovement = async () =>
      supabaseAdmin.from("pos_cash_movements").select(MOVEMENT_COLUMNS).eq("id", body.id).eq("store_id", storeId).maybeSingle();

    const { data: session, error: sErr } = await supabaseAdmin
      .from("pos_cash_sessions")
      .select("id, closed_at")
      .eq("id", body.session_id)
      .eq("store_id", storeId)
      .maybeSingle();
    if (sErr) return isMissingTable(sErr) ? c.json(notReady, NOT_READY) : c.json({ error: sErr.message }, 400);
    if (!session) return c.json({ error: "Cash session not found.", code: "session_not_found" }, 404);

    if (session.closed_at) {
      // A replay of a movement made before the drawer was closed is still the same movement.
      const { data: again } = await findMovement();
      if (again) return c.json({ movement: toMovement(again as unknown as CashMovementRow) }, 200);
      return c.json({ error: "The cash drawer is already closed.", code: "session_closed" }, 409);
    }

    const { data, error } = await supabaseAdmin
      .from("pos_cash_movements")
      .insert({
        id: body.id,
        store_id: storeId,
        session_id: body.session_id,
        kind: body.kind,
        amount: round2(body.amount),
        reason: body.reason,
        note: body.note ? body.note : null,
        staff_id: staff?.id ?? null,
        staff_name: actorName(c),
        created_at: new Date(body.created_at).toISOString(),
      })
      .select(MOVEMENT_COLUMNS)
      .single();
    if (error) {
      if (isMissingTable(error)) return c.json(notReady, NOT_READY);
      if (isUniqueViolation(error)) {
        // The till sent this movement before: answer with the stored one.
        const { data: again } = await findMovement();
        if (again) return c.json({ movement: toMovement(again as unknown as CashMovementRow) }, 200);
        return c.json({ error: "That movement id is already used.", code: "id_conflict" }, 400);
      }
      return c.json({ error: error.message }, 400);
    }
    return c.json({ movement: toMovement(data as unknown as CashMovementRow) }, 201);
  }
);

export default app;
