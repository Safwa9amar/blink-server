-- Blink POS — refresh tokens survive two requests refreshing at the same moment.
--
-- Before: every refresh replaced pos_sessions.refresh_hash. When two requests of the same till
-- refreshed together (page load + background sync), both got a new refresh token but only the
-- LAST one written stayed valid; if the browser kept the other one, the till was signed out at
-- its next refresh.
--
-- Now: a refresh inside the grace window after a rotation does not replace the current token; it
-- adds a sibling (alt_refresh_hashes). Every token handed out during the race stays valid, and the
-- first refresh after the window keeps the one the till actually presents and drops the others.
-- The token that was just used (prev_refresh_hash) only works during the window, so the requests
-- racing with it can still find the session; after the window a used token is dead, as before.

ALTER TABLE public.pos_sessions
  ADD COLUMN IF NOT EXISTS alt_refresh_hashes text[] NOT NULL DEFAULT '{}',
  ADD COLUMN IF NOT EXISTS prev_refresh_hash text,
  ADD COLUMN IF NOT EXISTS refresh_rotated_at timestamptz;
CREATE INDEX IF NOT EXISTS idx_pos_sessions_alt_refresh ON public.pos_sessions USING gin (alt_refresh_hashes);

CREATE OR REPLACE FUNCTION public.pos_session_refresh(
  p_hash text, p_new_hash text, p_expires_at timestamptz, p_grace_s integer DEFAULT 60
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  s pos_sessions%ROWTYPE;
  v_in_grace boolean;
BEGIN
  SELECT * INTO s
    FROM pos_sessions
   WHERE refresh_hash = p_hash OR alt_refresh_hashes @> ARRAY[p_hash] OR prev_refresh_hash = p_hash
   ORDER BY (refresh_hash = p_hash) DESC
   LIMIT 1
   FOR UPDATE;
  IF NOT FOUND OR s.revoked_at IS NOT NULL OR s.expires_at <= now() THEN
    RETURN NULL;
  END IF;
  v_in_grace := s.refresh_rotated_at IS NOT NULL
                AND now() - s.refresh_rotated_at < make_interval(secs => p_grace_s);
  -- The token used for the last rotation is only good while its race can still be running.
  IF s.refresh_hash <> p_hash AND NOT (s.alt_refresh_hashes @> ARRAY[p_hash]) AND NOT v_in_grace THEN
    RETURN NULL;
  END IF;

  IF v_in_grace THEN
    -- Another request of this till just rotated: hand out a sibling, keep the current token.
    IF cardinality(s.alt_refresh_hashes) >= 10 THEN
      RETURN NULL;  -- far more refreshes in one minute than any till makes
    END IF;
    UPDATE pos_sessions
       SET alt_refresh_hashes = array_append(alt_refresh_hashes, p_new_hash),
           last_used_at = now()
     WHERE id = s.id;
  ELSE
    UPDATE pos_sessions
       SET refresh_hash = p_new_hash,
           alt_refresh_hashes = '{}',
           prev_refresh_hash = p_hash,
           refresh_rotated_at = now(),
           expires_at = p_expires_at,
           last_used_at = now()
     WHERE id = s.id;
  END IF;
  RETURN jsonb_build_object('id', s.id, 'store_id', s.store_id, 'user_id', s.user_id, 'staff_id', s.staff_id);
END;
$$;

REVOKE EXECUTE ON FUNCTION public.pos_session_refresh(text, text, timestamptz, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.pos_session_refresh(text, text, timestamptz, integer) TO service_role;

NOTIFY pgrst, 'reload schema';
