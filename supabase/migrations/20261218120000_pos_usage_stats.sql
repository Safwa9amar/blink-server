-- Blink POS usage statistics: how the till is used, for the product team (admin dashboard "POS usage").
--   pos_usage_daily    per store, per day, per (kind, key): a counter. kind = 'page' (route pattern, e.g. /suppliers/[id])
--                      or 'feature' (a fixed identifier such as sale.cash). Counts only: never names, ids, amounts or search text.
--   pos_usage_add      adds a batch of counts (POST /pos/usage). Service role only.
--   pos_usage_report   the aggregates behind GET /admin/pos-usage, incl. the operations the tills queued (pos_sync_ops).
-- Idempotent: safe to run twice. The API answers "nothing recorded" until this has been applied.

CREATE TABLE IF NOT EXISTS public.pos_usage_daily (
  store_id   uuid        NOT NULL REFERENCES public.stores(id) ON DELETE CASCADE,
  day        date        NOT NULL,
  kind       text        NOT NULL CHECK (kind IN ('page', 'feature')),
  key        text        NOT NULL CHECK (char_length(key) BETWEEN 1 AND 80),
  count      integer     NOT NULL DEFAULT 0 CHECK (count >= 0),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (store_id, day, kind, key)
);
CREATE INDEX IF NOT EXISTS idx_pos_usage_daily_day_kind ON public.pos_usage_daily (day, kind);

ALTER TABLE public.pos_usage_daily ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.pos_usage_daily FROM anon, authenticated;

-- ─── pos_usage_add: p_events = [{ kind, key, day, count }] ──────────────
CREATE OR REPLACE FUNCTION public.pos_usage_add(p_store_id uuid, p_events jsonb)
RETURNS integer
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  v_n integer;
BEGIN
  IF p_events IS NULL OR jsonb_typeof(p_events) <> 'array' THEN
    RETURN 0;
  END IF;
  -- One row per (day, kind, key) so a batch never touches the same row twice.
  WITH ev AS (
    SELECT (e->>'day')::date AS day, e->>'kind' AS kind, e->>'key' AS key, sum((e->>'count')::int)::int AS count
    FROM jsonb_array_elements(p_events) AS e
    GROUP BY 1, 2, 3
  ), up AS (
    INSERT INTO public.pos_usage_daily AS u (store_id, day, kind, key, count)
    SELECT p_store_id, day, kind, key, count FROM ev
    ON CONFLICT (store_id, day, kind, key)
    DO UPDATE SET count = u.count + excluded.count, updated_at = now()
    RETURNING 1
  )
  SELECT count(*) INTO v_n FROM up;
  RETURN coalesce(v_n, 0);
END;
$$;

-- ─── pos_usage_report ──────────────────────────────────────────────────
-- Aggregates over [p_from, p_to] (days, inclusive), optionally one store. The operations come from pos_sync_ops
-- (occurred_at, in the Algiers calendar), so the page has data from the day the offline sync shipped.
CREATE OR REPLACE FUNCTION public.pos_usage_report(p_from date, p_to date, p_store_id uuid DEFAULT NULL)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  v_totals jsonb;
  v_pages jsonb;
  v_features jsonb;
  v_daily jsonb;
  v_stores jsonb;
  v_ops jsonb;
BEGIN
  SELECT jsonb_build_object(
           'page_views', coalesce(sum(count) FILTER (WHERE kind = 'page'), 0),
           'feature_uses', coalesce(sum(count) FILTER (WHERE kind = 'feature'), 0),
           'active_stores', count(DISTINCT store_id),
           'active_days', count(DISTINCT day))
    INTO v_totals
    FROM public.pos_usage_daily
   WHERE day BETWEEN p_from AND p_to AND (p_store_id IS NULL OR store_id = p_store_id);

  SELECT coalesce(jsonb_agg(jsonb_build_object('key', key, 'count', n, 'stores', s) ORDER BY n DESC, key), '[]'::jsonb) INTO v_pages
    FROM (SELECT key, sum(count)::bigint AS n, count(DISTINCT store_id) AS s FROM public.pos_usage_daily
           WHERE kind = 'page' AND day BETWEEN p_from AND p_to AND (p_store_id IS NULL OR store_id = p_store_id)
           GROUP BY key ORDER BY 2 DESC, 1 LIMIT 500) t;

  SELECT coalesce(jsonb_agg(jsonb_build_object('key', key, 'count', n, 'stores', s) ORDER BY n DESC, key), '[]'::jsonb) INTO v_features
    FROM (SELECT key, sum(count)::bigint AS n, count(DISTINCT store_id) AS s FROM public.pos_usage_daily
           WHERE kind = 'feature' AND day BETWEEN p_from AND p_to AND (p_store_id IS NULL OR store_id = p_store_id)
           GROUP BY key ORDER BY 2 DESC, 1 LIMIT 500) t;

  SELECT coalesce(jsonb_agg(jsonb_build_object('day', day, 'page_views', pv, 'feature_uses', fu, 'active_stores', s) ORDER BY day), '[]'::jsonb) INTO v_daily
    FROM (SELECT day, coalesce(sum(count) FILTER (WHERE kind = 'page'), 0)::bigint AS pv,
                 coalesce(sum(count) FILTER (WHERE kind = 'feature'), 0)::bigint AS fu, count(DISTINCT store_id) AS s
            FROM public.pos_usage_daily
           WHERE day BETWEEN p_from AND p_to AND (p_store_id IS NULL OR store_id = p_store_id)
           GROUP BY day) t;

  SELECT coalesce(jsonb_agg(jsonb_build_object('store_id', store_id, 'name', name, 'page_views', pv, 'feature_uses', fu, 'last_day', last_day)
                            ORDER BY pv + fu DESC, name), '[]'::jsonb) INTO v_stores
    FROM (SELECT d.store_id, coalesce(st.name, '') AS name,
                 coalesce(sum(d.count) FILTER (WHERE d.kind = 'page'), 0)::bigint AS pv,
                 coalesce(sum(d.count) FILTER (WHERE d.kind = 'feature'), 0)::bigint AS fu, max(d.day) AS last_day
            FROM public.pos_usage_daily d LEFT JOIN public.stores st ON st.id = d.store_id
           WHERE d.day BETWEEN p_from AND p_to AND (p_store_id IS NULL OR d.store_id = p_store_id)
           GROUP BY d.store_id, st.name ORDER BY 3 + 4 DESC, 2 LIMIT 50) t;

  SELECT coalesce(jsonb_agg(jsonb_build_object('kind', kind, 'count', n, 'stores', s) ORDER BY n DESC, kind), '[]'::jsonb) INTO v_ops
    FROM (SELECT kind, count(*)::bigint AS n, count(DISTINCT store_id) AS s FROM public.pos_sync_ops
           WHERE (occurred_at AT TIME ZONE 'Africa/Algiers')::date BETWEEN p_from AND p_to AND (p_store_id IS NULL OR store_id = p_store_id)
           GROUP BY kind ORDER BY 2 DESC, 1 LIMIT 200) t;

  RETURN jsonb_build_object('totals', v_totals, 'pages', v_pages, 'features', v_features, 'daily', v_daily, 'stores', v_stores, 'operations', v_ops);
END;
$$;

REVOKE EXECUTE ON FUNCTION public.pos_usage_add(uuid, jsonb) FROM public, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.pos_usage_add(uuid, jsonb) TO service_role;
REVOKE EXECUTE ON FUNCTION public.pos_usage_report(date, date, uuid) FROM public, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.pos_usage_report(date, date, uuid) TO service_role;

NOTIFY pgrst, 'reload schema';
