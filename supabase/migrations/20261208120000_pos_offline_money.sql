-- Blink POS — offline "daily money" (stage 2). Handlers: src/lib/pos-sync-money-handlers.ts.
--
-- The functions below are the client-id variants of what the live till calls
-- (pos_record_customer_payment / pos_write_off_customer_debt in 20261129121030_pos_customers.sql;
-- the customer and category inserts of src/routes/pos/customers/crud.ts and finance/categories.ts).
-- The live ones are NOT changed. Differences: the row id comes from the till (so a repeated
-- operation is answered as a duplicate), the time is when it happened, a duplicate customer or
-- category is merged into the existing row (aliased), and a write-off is clamped instead of refused.
-- KEEP IN STEP with the live functions: rounding, balance arithmetic, the lock on the customer row.
-- scripts/sql/pos-offline-money-scenarios.sql checks all of this; run it after changing either side.
-- pos_void_customer_payment is reused unchanged.

-- ─── Aliases: a client id that was merged into an existing row ─────
-- Generic: `entity` names the kind of row ('customer', 'expense_category', 'income_category' now;
-- later stages add 'product', 'supplier'). Looked up by src/lib/pos-sync-aliases.ts.
CREATE TABLE IF NOT EXISTS public.pos_sync_aliases (
  store_id   uuid NOT NULL REFERENCES public.stores(id) ON DELETE CASCADE,
  entity     text NOT NULL CHECK (btrim(entity) <> ''),
  client_id  uuid NOT NULL,
  server_id  uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (store_id, entity, client_id)
);
ALTER TABLE public.pos_sync_aliases ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.pos_sync_aliases FROM anon, authenticated;

-- ─── Tills keep copies of these tables: remember deletes ───────────
-- (pos_customers and store_products already have the trigger from 20261207120000.)
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['pos_payments', 'pos_repair_jobs', 'pos_expenses', 'pos_capital_entries', 'pos_expense_categories', 'pos_income_categories']
  LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS trg_%s_tombstone ON public.%I', t, t);
    EXECUTE format('CREATE TRIGGER trg_%s_tombstone AFTER DELETE ON public.%I FOR EACH ROW EXECUTE FUNCTION public.pos_tombstone()', t, t);
  END LOOP;
END $$;

-- ─── New customer from a till ─────────────────────────────────────
-- Same email, or same phone (last 9 digits) AND same name (case/space-insensitive): merged into the
-- existing customer. Same phone, other name: created and reported (the live app allows it).
CREATE OR REPLACE FUNCTION public.pos_customer_create_offline(
  p_store_id      uuid,
  p_customer_id   uuid,      -- generated on the till
  p_name          text,
  p_phone         text,
  p_email         text,
  p_address       text,
  p_credit_limit  numeric,
  p_blink_user_id uuid
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  v_key        text := nullif(right(regexp_replace(coalesce(p_phone, ''), '\D', '', 'g'), 9), '');
  v_norm       text := lower(regexp_replace(btrim(p_name), '\s+', ' ', 'g'));
  v_row        pos_customers%ROWTYPE;
  v_alias      uuid;
  v_match      uuid;
  v_match_name text;
  v_same       uuid;
  v_same_name  text;
BEGIN
  -- One customer create per store at a time, so two tills cannot both miss each other's row.
  PERFORM pg_advisory_xact_lock(hashtextextended('pos_customers:' || p_store_id::text, 0));

  SELECT * INTO v_row FROM pos_customers WHERE id = p_customer_id;
  IF FOUND THEN
    IF v_row.store_id <> p_store_id THEN
      RAISE EXCEPTION 'id_conflict';
    END IF;
    RETURN jsonb_build_object('customer_id', v_row.id, 'customer_name', v_row.name, 'created', false, 'duplicate', true);
  END IF;

  SELECT a.server_id INTO v_alias FROM pos_sync_aliases a
   WHERE a.store_id = p_store_id AND a.entity = 'customer' AND a.client_id = p_customer_id;
  IF FOUND THEN
    SELECT c.name INTO v_match_name FROM pos_customers c WHERE c.id = v_alias;
    RETURN jsonb_build_object('customer_id', v_alias, 'customer_name', v_match_name, 'client_id', p_customer_id, 'merged', true, 'duplicate', true);
  END IF;

  IF p_email IS NOT NULL THEN
    SELECT c.id, c.name INTO v_match, v_match_name FROM pos_customers c
     WHERE c.store_id = p_store_id AND c.email = p_email LIMIT 1;
  END IF;
  IF v_match IS NULL AND v_key IS NOT NULL AND length(v_key) = 9 THEN
    SELECT c.id, c.name INTO v_match, v_match_name FROM pos_customers c
     WHERE c.store_id = p_store_id AND c.phone_key = v_key
       AND lower(regexp_replace(btrim(c.name), '\s+', ' ', 'g')) = v_norm
     ORDER BY c.created_at LIMIT 1;
  END IF;

  IF v_match IS NOT NULL THEN
    INSERT INTO pos_sync_aliases (store_id, entity, client_id, server_id)
    VALUES (p_store_id, 'customer', p_customer_id, v_match) ON CONFLICT DO NOTHING;
    -- The till that made the id drops it and re-reads the real row.
    INSERT INTO pos_tombstones (store_id, table_name, row_id) VALUES (p_store_id, 'pos_customers', p_customer_id);
    UPDATE pos_customers SET updated_at = now() WHERE id = v_match;
    RETURN jsonb_build_object('customer_id', v_match, 'customer_name', v_match_name, 'client_id', p_customer_id, 'merged', true);
  END IF;

  IF v_key IS NOT NULL AND length(v_key) = 9 THEN
    SELECT c.id, c.name INTO v_same, v_same_name FROM pos_customers c
     WHERE c.store_id = p_store_id AND c.phone_key = v_key ORDER BY c.created_at LIMIT 1;
  END IF;

  INSERT INTO pos_customers (id, store_id, name, phone, phone_key, email, address, credit_limit, blink_user_id)
  VALUES (p_customer_id, p_store_id, p_name, p_phone, v_key, p_email, p_address, p_credit_limit, p_blink_user_id);
  RETURN jsonb_build_object('customer_id', p_customer_id, 'customer_name', p_name, 'created', true,
                            'same_phone_as', v_same, 'same_phone_name', v_same_name);
END $$;

-- ─── A customer's payment, made on a till ─────────────────────────
-- Like pos_record_customer_payment, plus: the payment id comes from the till (repeat = duplicate),
-- payment_date is when it happened, and the result says what the balance was before.
CREATE OR REPLACE FUNCTION public.pos_record_customer_payment_offline(
  p_store_id      uuid,
  p_customer_id   uuid,
  p_payment_id    uuid,
  p_amount        numeric,
  p_notes         text,
  p_occurred_at   timestamptz,
  p_staff_id      uuid,
  p_actor_user_id uuid
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  v_amount   numeric(12,2) := round(p_amount, 2);
  v_existing pos_payments%ROWTYPE;
  v_name     text;
  v_before   numeric(12,2);
  v_after    numeric(12,2);
BEGIN
  IF v_amount IS NULL OR v_amount <= 0 THEN
    RAISE EXCEPTION 'invalid_amount';
  END IF;

  SELECT * INTO v_existing FROM pos_payments WHERE id = p_payment_id;
  IF FOUND THEN
    IF v_existing.store_id <> p_store_id THEN
      RAISE EXCEPTION 'id_conflict';
    END IF;
    SELECT c.name, c.balance INTO v_name, v_after FROM pos_customers c WHERE c.id = v_existing.customer_id;
    RETURN jsonb_build_object('payment_id', p_payment_id, 'customer_id', v_existing.customer_id, 'customer_name', v_name,
                              'balance', v_after, 'duplicate', true);
  END IF;

  SELECT c.name, c.balance INTO v_name, v_before
    FROM pos_customers c
   WHERE c.id = p_customer_id AND c.store_id = p_store_id
     FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'customer_not_found';
  END IF;

  INSERT INTO pos_payments (id, store_id, customer_id, amount, notes, kind, payment_date, staff_id, actor_user_id)
  VALUES (p_payment_id, p_store_id, p_customer_id, v_amount, nullif(btrim(p_notes), ''), 'payment',
          least(coalesce(p_occurred_at, now()), now()), p_staff_id, p_actor_user_id);

  UPDATE pos_customers c SET balance = round(c.balance - v_amount, 2)
   WHERE c.id = p_customer_id
   RETURNING c.balance INTO v_after;

  RETURN jsonb_build_object('payment_id', p_payment_id, 'customer_id', p_customer_id, 'customer_name', v_name,
                            'balance_before', v_before, 'balance', v_after, 'duplicate', false);
END $$;

-- ─── A write-off, made on a till ──────────────────────────────────
-- Like pos_write_off_customer_debt, except it never refuses for "more than owed": it forgives what
-- is still owed (the balance may have dropped since the till last synced) and says so.
CREATE OR REPLACE FUNCTION public.pos_write_off_customer_debt_offline(
  p_store_id      uuid,
  p_customer_id   uuid,
  p_payment_id    uuid,
  p_amount        numeric,
  p_reason        text,
  p_occurred_at   timestamptz,
  p_staff_id      uuid,
  p_actor_user_id uuid
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  v_amount   numeric(12,2) := round(p_amount, 2);
  v_existing pos_payments%ROWTYPE;
  v_name     text;
  v_before   numeric(12,2);
  v_after    numeric(12,2);
  v_apply    numeric(12,2);
BEGIN
  IF v_amount IS NULL OR v_amount <= 0 THEN
    RAISE EXCEPTION 'invalid_amount';
  END IF;
  IF p_reason IS NULL OR btrim(p_reason) = '' THEN
    RAISE EXCEPTION 'reason_required';
  END IF;

  SELECT * INTO v_existing FROM pos_payments WHERE id = p_payment_id;
  IF FOUND THEN
    IF v_existing.store_id <> p_store_id THEN
      RAISE EXCEPTION 'id_conflict';
    END IF;
    SELECT c.name, c.balance INTO v_name, v_after FROM pos_customers c WHERE c.id = v_existing.customer_id;
    RETURN jsonb_build_object('payment_id', p_payment_id, 'customer_id', v_existing.customer_id, 'customer_name', v_name,
                              'balance', v_after, 'duplicate', true);
  END IF;

  SELECT c.name, c.balance INTO v_name, v_before
    FROM pos_customers c
   WHERE c.id = p_customer_id AND c.store_id = p_store_id
     FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'customer_not_found';
  END IF;

  IF v_before <= 0 THEN
    RETURN jsonb_build_object('payment_id', NULL, 'customer_id', p_customer_id, 'customer_name', v_name, 'requested', v_amount,
                              'applied', 0, 'balance_before', v_before, 'balance', v_before,
                              'clamped', false, 'nothing_to_forgive', true, 'duplicate', false);
  END IF;

  v_apply := least(v_amount, round(v_before, 2));
  INSERT INTO pos_payments (id, store_id, customer_id, amount, notes, kind, payment_date, staff_id, actor_user_id)
  VALUES (p_payment_id, p_store_id, p_customer_id, v_apply, btrim(p_reason), 'write_off',
          least(coalesce(p_occurred_at, now()), now()), p_staff_id, p_actor_user_id);

  UPDATE pos_customers c SET balance = round(c.balance - v_apply, 2)
   WHERE c.id = p_customer_id
   RETURNING c.balance INTO v_after;

  RETURN jsonb_build_object('payment_id', p_payment_id, 'customer_id', p_customer_id, 'customer_name', v_name, 'requested', v_amount,
                            'applied', v_apply, 'balance_before', v_before, 'balance', v_after,
                            'clamped', v_apply < v_amount, 'nothing_to_forgive', false, 'duplicate', false);
END $$;

-- ─── A new expense / income category, made on a till ──────────────
-- p_type 'expense' | 'income'. A category with the same name already exists: merged (aliased).
CREATE OR REPLACE FUNCTION public.pos_finance_category_create_offline(
  p_store_id    uuid,
  p_type        text,
  p_category_id uuid,
  p_name        text
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  v_table    text;
  v_entity   text;
  v_store    uuid;
  v_existing uuid;
BEGIN
  IF p_type NOT IN ('expense', 'income') THEN
    RAISE EXCEPTION 'invalid_type';
  END IF;
  v_table := CASE p_type WHEN 'expense' THEN 'pos_expense_categories' ELSE 'pos_income_categories' END;
  v_entity := p_type || '_category';
  PERFORM pg_advisory_xact_lock(hashtextextended(v_table || ':' || p_store_id::text, 0));

  EXECUTE format('SELECT store_id FROM public.%I WHERE id = $1', v_table) INTO v_store USING p_category_id;
  IF v_store IS NOT NULL THEN
    IF v_store <> p_store_id THEN
      RAISE EXCEPTION 'id_conflict';
    END IF;
    RETURN jsonb_build_object('category_id', p_category_id, 'created', false, 'duplicate', true);
  END IF;

  SELECT a.server_id INTO v_existing FROM pos_sync_aliases a
   WHERE a.store_id = p_store_id AND a.entity = v_entity AND a.client_id = p_category_id;
  IF FOUND THEN
    RETURN jsonb_build_object('category_id', v_existing, 'client_id', p_category_id, 'merged', true, 'duplicate', true);
  END IF;

  EXECUTE format('SELECT id FROM public.%I WHERE store_id = $1 AND name = $2', v_table) INTO v_existing USING p_store_id, p_name;
  IF v_existing IS NOT NULL THEN
    INSERT INTO pos_sync_aliases (store_id, entity, client_id, server_id)
    VALUES (p_store_id, v_entity, p_category_id, v_existing) ON CONFLICT DO NOTHING;
    INSERT INTO pos_tombstones (store_id, table_name, row_id) VALUES (p_store_id, v_table, p_category_id);
    EXECUTE format('UPDATE public.%I SET updated_at = now() WHERE id = $1', v_table) USING v_existing;
    RETURN jsonb_build_object('category_id', v_existing, 'client_id', p_category_id, 'merged', true);
  END IF;

  EXECUTE format('INSERT INTO public.%I (id, store_id, name) VALUES ($1, $2, $3)', v_table) USING p_category_id, p_store_id, p_name;
  RETURN jsonb_build_object('category_id', p_category_id, 'created', true);
END $$;

-- ─── What the shop owes its suppliers, for the till's debts page ───
-- One jsonb value, not a set of rows: PostgREST caps any response at 1000 rows. Biggest debt first.
-- Stage 3 replaces this with the full supplier tables.
CREATE OR REPLACE FUNCTION public.pos_debt_suppliers(p_store_id uuid)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = public
AS $$
  SELECT coalesce(jsonb_agg(jsonb_build_object(
           'id', s.id,
           'name', s.name,
           'phone', nullif(btrim(s.phone), ''),
           'balance', round(s.balance, 2),
           'last_payment_date', (SELECT max(p.payment_date) FROM pos_supplier_payments p WHERE p.supplier_id = s.id)
         ) ORDER BY s.balance DESC, s.id), '[]'::jsonb)
    FROM pos_suppliers s
   WHERE s.store_id = p_store_id AND round(s.balance, 2) > 0;
$$;

REVOKE EXECUTE ON FUNCTION public.pos_customer_create_offline(uuid, uuid, text, text, text, text, numeric, uuid) FROM public, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.pos_record_customer_payment_offline(uuid, uuid, uuid, numeric, text, timestamptz, uuid, uuid) FROM public, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.pos_write_off_customer_debt_offline(uuid, uuid, uuid, numeric, text, timestamptz, uuid, uuid) FROM public, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.pos_finance_category_create_offline(uuid, text, uuid, text) FROM public, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.pos_debt_suppliers(uuid) FROM public, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.pos_debt_suppliers(uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.pos_customer_create_offline(uuid, uuid, text, text, text, text, numeric, uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.pos_record_customer_payment_offline(uuid, uuid, uuid, numeric, text, timestamptz, uuid, uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.pos_write_off_customer_debt_offline(uuid, uuid, uuid, numeric, text, timestamptz, uuid, uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.pos_finance_category_create_offline(uuid, text, uuid, text) TO service_role;

NOTIFY pgrst, 'reload schema';
