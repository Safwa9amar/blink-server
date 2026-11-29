-- Blink POS — customers & debts. Customer balances change ONLY here.
--   balance = what the customer owes the shop. A payment / write-off lowers it,
--   voiding one gives it back. (Credit sales raise it inside pos_complete_sale.)
-- Errors are raised as 'code[:detail]' so blink-server can map them to 4xx.

-- Record money received from a customer (kind = payment). Overpaying is allowed
-- (a negative balance means the customer is in credit), like the old POS.
CREATE OR REPLACE FUNCTION public.pos_record_customer_payment(
  p_store_id uuid,
  p_customer_id uuid,
  p_amount numeric,
  p_notes text,
  p_staff_id uuid,
  p_actor_user_id uuid
) RETURNS TABLE (payment_id uuid, balance numeric)
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  v_amount numeric(12,2) := round(p_amount, 2);
  v_balance numeric(12,2);
  v_payment uuid;
BEGIN
  IF v_amount IS NULL OR v_amount <= 0 THEN
    RAISE EXCEPTION 'invalid_amount';
  END IF;

  SELECT c.balance INTO v_balance
    FROM pos_customers c
   WHERE c.id = p_customer_id AND c.store_id = p_store_id
     FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'customer_not_found';
  END IF;

  INSERT INTO pos_payments (store_id, customer_id, amount, notes, kind, staff_id, actor_user_id)
  VALUES (p_store_id, p_customer_id, v_amount, nullif(btrim(p_notes), ''), 'payment', p_staff_id, p_actor_user_id)
  RETURNING id INTO v_payment;

  UPDATE pos_customers c SET balance = round(c.balance - v_amount, 2)
   WHERE c.id = p_customer_id
   RETURNING c.balance INTO v_balance;

  RETURN QUERY SELECT v_payment, v_balance;
END $$;

-- Forgive some or all of a customer's debt. Recorded as a write_off entry: it
-- lowers the balance and shows in the history, but is never money received.
CREATE OR REPLACE FUNCTION public.pos_write_off_customer_debt(
  p_store_id uuid,
  p_customer_id uuid,
  p_amount numeric,
  p_reason text,
  p_staff_id uuid,
  p_actor_user_id uuid
) RETURNS TABLE (payment_id uuid, balance numeric)
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  v_amount numeric(12,2) := round(p_amount, 2);
  v_balance numeric(12,2);
  v_payment uuid;
BEGIN
  IF v_amount IS NULL OR v_amount <= 0 THEN
    RAISE EXCEPTION 'invalid_amount';
  END IF;
  IF p_reason IS NULL OR btrim(p_reason) = '' THEN
    RAISE EXCEPTION 'reason_required';
  END IF;

  SELECT c.balance INTO v_balance
    FROM pos_customers c
   WHERE c.id = p_customer_id AND c.store_id = p_store_id
     FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'customer_not_found';
  END IF;

  IF v_amount > round(v_balance, 2) THEN
    RAISE EXCEPTION 'amount_exceeds_balance:%', round(v_balance, 2);
  END IF;

  INSERT INTO pos_payments (store_id, customer_id, amount, notes, kind, staff_id, actor_user_id)
  VALUES (p_store_id, p_customer_id, v_amount, btrim(p_reason), 'write_off', p_staff_id, p_actor_user_id)
  RETURNING id INTO v_payment;

  UPDATE pos_customers c SET balance = round(c.balance - v_amount, 2)
   WHERE c.id = p_customer_id
   RETURNING c.balance INTO v_balance;

  RETURN QUERY SELECT v_payment, v_balance;
END $$;

-- Void a payment / write-off recorded by mistake. The row is kept (history shows
-- what was entered and who corrected it) but no longer counts; the amount goes
-- back onto the balance. Voiding twice is rejected so the balance moves once.
CREATE OR REPLACE FUNCTION public.pos_void_customer_payment(
  p_store_id uuid,
  p_payment_id uuid,
  p_reason text,
  p_staff_id uuid,
  p_actor_user_id uuid
) RETURNS TABLE (customer_id uuid, balance numeric)
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  v_customer uuid;
  v_amount numeric(12,2);
  v_voided timestamptz;
  v_balance numeric(12,2);
BEGIN
  IF p_reason IS NULL OR btrim(p_reason) = '' THEN
    RAISE EXCEPTION 'reason_required';
  END IF;

  -- Lock order is always customer -> payment, matching the other functions.
  SELECT p.customer_id INTO v_customer
    FROM pos_payments p
   WHERE p.id = p_payment_id AND p.store_id = p_store_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'payment_not_found';
  END IF;

  PERFORM 1 FROM pos_customers c WHERE c.id = v_customer AND c.store_id = p_store_id FOR UPDATE;

  SELECT p.amount, p.voided_at INTO v_amount, v_voided
    FROM pos_payments p
   WHERE p.id = p_payment_id AND p.store_id = p_store_id
     FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'payment_not_found';
  END IF;
  IF v_voided IS NOT NULL THEN
    RAISE EXCEPTION 'already_voided';
  END IF;

  UPDATE pos_payments p
     SET voided_at = now(),
         void_reason = left(btrim(p_reason), 190),
         voided_by_staff_id = p_staff_id,
         voided_by_user_id = p_actor_user_id
   WHERE p.id = p_payment_id;

  UPDATE pos_customers c SET balance = round(c.balance + v_amount, 2)
   WHERE c.id = v_customer
   RETURNING c.balance INTO v_balance;

  RETURN QUERY SELECT v_customer, v_balance;
END $$;

REVOKE EXECUTE ON FUNCTION public.pos_record_customer_payment(uuid, uuid, numeric, text, uuid, uuid) FROM public, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.pos_write_off_customer_debt(uuid, uuid, numeric, text, uuid, uuid) FROM public, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.pos_void_customer_payment(uuid, uuid, text, uuid, uuid) FROM public, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.pos_record_customer_payment(uuid, uuid, numeric, text, uuid, uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.pos_write_off_customer_debt(uuid, uuid, numeric, text, uuid, uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.pos_void_customer_payment(uuid, uuid, text, uuid, uuid) TO service_role;
