-- Console analytics, Blink POS overview and catalog / people / trip search.
--
-- Read-only SQL functions the dashboard console calls through rpc() with the
-- service role. Nothing here creates a table; everything is `create or replace`
-- and safe to run twice. Every function is revoked from public / anon /
-- authenticated and granted to service_role only (private stores' catalogs and
-- owners' personal data must never reach a client key).
--
-- Conventions
--   * Day / week / month boundaries are Africa/Algiers (UTC+1, no DST). Weeks
--     start on Monday (date_trunc 'week'). Ranges are [p_from, p_to).
--   * Percentages are plain numbers 0..100 (one decimal), never fractions.
--   * Money is Da, rounded to 2 decimals. Counts are integers. No division by
--     zero: an empty denominator gives 0.
--   * Search text is folded with fold_search() (case, accents, Arabic hamza /
--     ta marbuta / tashkeel) and matched word by word; LIKE wildcards in the
--     user's text are escaped (console_like_words).
--   * List functions clamp p_limit to 1..200 and p_offset to >= 0, order
--     deterministically with the id as the last tie-break, and return
--     total_count (count(*) over ()) on every row.
--
-- Revenue ("what Blink earns on delivered orders") — analytics_overview.revenue
--   revenue = A + B
--   A. per DELIVERED order (at orders.delivered_at):
--        orders.service_fee
--        + round(orders.subtotal * orders.merchant_commission_rate, 2)   -- store orders only (type merchant / shopper)
--      The merchant commission uses the rate SNAPSHOTTED on the order
--      (20261018120000_pricing_config.sql), exactly like merchant dues
--      (src/lib/merchant-dues.ts, routes/merchant/dues-shared.ts). Orders
--      without a snapshot (placed before pricing config) count 0 here: the
--      server falls back to the store's current rate, which SQL cannot resolve.
--      service_fee is written on ONE order per checkout (checkoutAlreadyCharged),
--      so summing it never double counts a multi-store checkout.
--   B. per COMPLETED trip (at the delivered order's delivered_at, else trips.updated_at):
--        greatest(0, trips.estimated_payout - trips.net_payout)           -- the rider commission (tripWalletDelta)
--        - the coupon discount Blink funds on courier / ride jobs:
--          least(greatest(orders.discount, 0), greatest(orders.delivery_fee, 0))
--      A multi-store checkout has ONE trip (trips.order_id is unique, the lead
--      order), so its commission is counted once, never once per store.
--   NOT revenue: stamp duty (a tax collected for the state, "tax" party in
--   src/lib/pricing/simulate.ts), the rider's net payout, the store's share,
--   delivery fees as such, and POS sales / Flexy (those are the stores' money).
--   B can be negative on a heavily discounted job, as in the rider's Blink Cash.
--
-- "Orders" = orders PLACED in the range (created_at), every status.
-- "Active customers" = distinct customers with a delivered order in the range.
-- no_rider_rate = canceled with cancel_reason 'no_rider' / orders placed that
--   needed a Blink rider (everything except store orders delivered by the store's
--   own driver, delivery_mode = 'own'), as a percentage.
-- Out of stock = store_products.stock <= 0.
-- A POS sale counts as sales when cancelled_at is null, worth
--   total_amount - discount (as src/lib/pos-reports.ts netSaleAmount).

-- ─── Helpers (internal) ──────────────────────────────────────────────

-- "ahmed ben" -> {'%ahmed%','%ben%'}: folded words, % _ \ escaped, for
-- `fold_search(haystack) like all (console_like_words(q))`. Empty q -> {} (matches all).
create or replace function public.console_like_words(p_q text)
returns text[]
language sql
immutable
set search_path = public
as $$
  select coalesce(array(
    select '%' || replace(replace(replace(w, '\', '\\'), '%', '\%'), '_', '\_') || '%'
    from regexp_split_to_table(public.fold_search(trim(coalesce(p_q, ''))), '\s+') w
    where w <> ''
  ), '{}'::text[]);
$$;

create or replace function public.console_limit(p_limit int)
returns int
language sql
immutable
as $$ select greatest(1, least(coalesce(p_limit, 50), 200)); $$;

-- One period's headline numbers (see the revenue formula above).
create or replace function public.console_period_kpis(p_from timestamptz, p_to timestamptz, p_wilaya text)
returns table (revenue numeric, orders bigint, active_customers bigint, no_rider_rate numeric)
language sql
stable
set search_path = public
as $$
  with w as (select nullif(trim(coalesce(p_wilaya, '')), '') as v),
  placed as (
    select o.id, o.customer_id, o.status, o.cancel_reason, o.type, o.delivery_mode
    from orders o
    join users u on u.id = o.customer_id, w
    where o.created_at >= p_from and o.created_at < p_to
      and (w.v is null or public.fold_search(u.wilaya) = public.fold_search(w.v) or u.wilaya_code = w.v)
  ),
  delivered as (
    select o.customer_id,
           o.service_fee
             + case when o.type in ('merchant', 'shopper')
                    then round(o.subtotal * coalesce(o.merchant_commission_rate, 0), 2) else 0 end as fee
    from orders o
    join users u on u.id = o.customer_id, w
    where o.status = 'delivered' and o.delivered_at >= p_from and o.delivered_at < p_to
      and (w.v is null or public.fold_search(u.wilaya) = public.fold_search(w.v) or u.wilaya_code = w.v)
  ),
  trip_fee as (
    select greatest(0, t.estimated_payout - t.net_payout)
           - case when o.type in ('courier', 'ride')
                  then least(greatest(o.discount, 0), greatest(o.delivery_fee, 0)) else 0 end as fee
    from trips t
    left join orders o on o.id = t.order_id
    join users u on u.id = t.customer_id, w
    where t.status = 'completed'
      and coalesce(o.delivered_at, t.updated_at) >= p_from
      and coalesce(o.delivered_at, t.updated_at) < p_to
      and (w.v is null or public.fold_search(u.wilaya) = public.fold_search(w.v) or u.wilaya_code = w.v)
  )
  select
    round((select coalesce(sum(fee), 0) from delivered) + (select coalesce(sum(fee), 0) from trip_fee), 2),
    (select count(*) from placed),
    (select count(distinct customer_id) from delivered),
    coalesce(round(100.0
      * (select count(*) from placed where status = 'canceled' and cancel_reason = 'no_rider')
      / nullif((select count(*) from placed where not (type in ('merchant', 'shopper') and delivery_mode = 'own')), 0), 1), 0);
$$;

-- Each customer's first delivered order.
create or replace function public.console_first_delivered()
returns table (customer_id uuid, first_at timestamptz)
language sql
stable
set search_path = public
as $$
  select o.customer_id, min(o.delivered_at)
  from orders o
  where o.status = 'delivered' and o.delivered_at is not null
  group by 1;
$$;

-- Sum of Blink's commission on a store's delivered sales: each order at its
-- snapshotted rate, summed per distinct rate then rounded (feeFromSales).
create or replace function public.console_store_commission(p_store uuid)
returns numeric
language sql
stable
set search_path = public
as $$
  select coalesce(round(sum(round(s.sales * s.rate, 2)), 2), 0)
  from (
    select coalesce(o.merchant_commission_rate, 0) as rate, sum(o.subtotal) as sales
    from orders o
    where o.store_id = p_store and o.status = 'delivered'
    group by 1
  ) s;
$$;

-- ─── analytics_overview ──────────────────────────────────────────────

create or replace function public.analytics_overview(
  p_from timestamptz,
  p_to timestamptz,
  p_wilaya text default null
)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_to timestamptz := coalesce(p_to, now());
  v_from timestamptz := coalesce(p_from, coalesce(p_to, now()) - interval '30 days');
  v_tmp timestamptz;
  v_unit text;
  v_prev_from timestamptz;
  v_wilaya text := nullif(trim(coalesce(p_wilaya, '')), '');
  cur record;
  prv record;
  v_buckets jsonb;
  v_wilayas jsonb;
  v_stores jsonb;
begin
  if v_to < v_from then v_tmp := v_from; v_from := v_to; v_to := v_tmp; end if;
  if v_to = v_from then v_to := v_from + interval '1 day'; end if;
  v_unit := case
    when v_to - v_from <= interval '14 days' then 'day'
    when v_to - v_from <= interval '120 days' then 'week'
    else 'month' end;
  v_prev_from := v_from - (v_to - v_from);

  select * into cur from public.console_period_kpis(v_from, v_to, v_wilaya);
  select * into prv from public.console_period_kpis(v_prev_from, v_from, v_wilaya);

  -- Buckets, empty ones included. Series is generated on local (Algiers) wall time.
  select coalesce(jsonb_agg(jsonb_build_object(
      'start', to_char((g.ls at time zone 'Africa/Algiers') at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
      'merchant', coalesce(c.merchant, 0),
      'shopper', coalesce(c.shopper, 0),
      'courier', coalesce(c.courier, 0),
      'ride', coalesce(c.ride, 0)) order by g.ls), '[]'::jsonb)
  into v_buckets
  from generate_series(
         date_trunc(v_unit, v_from at time zone 'Africa/Algiers'),
         date_trunc(v_unit, (v_to - interval '1 microsecond') at time zone 'Africa/Algiers'),
         ('1 ' || v_unit)::interval) as g(ls)
  left join (
    select date_trunc(v_unit, o.created_at at time zone 'Africa/Algiers') as ls,
           count(*) filter (where o.type = 'merchant') as merchant,
           count(*) filter (where o.type = 'shopper') as shopper,
           count(*) filter (where o.type = 'courier') as courier,
           count(*) filter (where o.type = 'ride') as ride
    from orders o
    join users u on u.id = o.customer_id
    where o.created_at >= v_from and o.created_at < v_to
      and (v_wilaya is null or public.fold_search(u.wilaya) = public.fold_search(v_wilaya) or u.wilaya_code = v_wilaya)
    group by 1
  ) c on c.ls = g.ls;

  select coalesce(jsonb_agg(jsonb_build_object('wilaya', x.wilaya, 'orders', x.n) order by x.n desc, x.wilaya), '[]'::jsonb)
  into v_wilayas
  from (
    -- Grouped by code when there is one; some names carry their code ("Adrar (1)").
    select coalesce(min(nullif(trim(regexp_replace(u.wilaya, '\s*\(\d+\)\s*$', '')), '')), 'unknown') as wilaya, count(*) as n
    from orders o
    join users u on u.id = o.customer_id
    where o.created_at >= v_from and o.created_at < v_to
      and (v_wilaya is null or public.fold_search(u.wilaya) = public.fold_search(v_wilaya) or u.wilaya_code = v_wilaya)
    group by coalesce(nullif(u.wilaya_code, ''), public.fold_search(u.wilaya), '')
  ) x;

  select coalesce(jsonb_agg(jsonb_build_object(
      'id', x.id, 'name', x.name, 'orders', x.orders, 'sales', x.sales, 'rating', x.rating)
      order by x.sales desc, x.orders desc, x.id), '[]'::jsonb)
  into v_stores
  from (
    select s.id, s.name,
           count(*) as orders,
           round(coalesce(sum(o.subtotal) filter (where o.status = 'delivered'), 0), 2) as sales,
           round(s.rating::numeric, 2) as rating
    from orders o
    join stores s on s.id = o.store_id
    join users u on u.id = o.customer_id
    where o.created_at >= v_from and o.created_at < v_to
      and (v_wilaya is null or public.fold_search(u.wilaya) = public.fold_search(v_wilaya) or u.wilaya_code = v_wilaya)
    group by s.id, s.name, s.rating
    order by 4 desc, 3 desc, s.id
    limit 10
  ) x;

  return jsonb_build_object(
    'kpis', jsonb_build_object(
      'revenue', cur.revenue, 'revenue_prev', prv.revenue,
      'orders', cur.orders, 'orders_prev', prv.orders,
      'active_customers', cur.active_customers, 'active_customers_prev', prv.active_customers,
      'no_rider_rate', cur.no_rider_rate, 'no_rider_rate_prev', prv.no_rider_rate),
    'buckets', v_buckets,
    'by_wilaya', v_wilayas,
    'top_stores', v_stores);
end;
$$;

-- ─── analytics_retention ─────────────────────────────────────────────
-- Cohort = month (Algiers) of a customer's FIRST delivered order, for the last
-- p_months months (1..24, current month included). months[k] = % of the cohort
-- with a delivered order k months after the cohort month (months[0] is 100);
-- only months that have already started are listed.

create or replace function public.analytics_retention(p_months int default 6)
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  with params as (
    select greatest(1, least(coalesce(p_months, 6), 24)) as n,
           date_trunc('month', now() at time zone 'Africa/Algiers') as this_month
  ),
  d as (
    select o.customer_id, date_trunc('month', o.delivered_at at time zone 'Africa/Algiers') as m
    from orders o
    where o.status = 'delivered' and o.delivered_at is not null
    group by 1, 2
  ),
  first_m as (select customer_id, min(m) as cohort from d group by 1),
  cohorts as (
    select f.cohort, count(*) as size
    from first_m f, params p
    where f.cohort > p.this_month - (p.n || ' months')::interval
    group by f.cohort
  ),
  activity as (
    select f.cohort,
           ((extract(year from age(d.m, f.cohort)) * 12) + extract(month from age(d.m, f.cohort)))::int as k,
           count(*) as n
    from first_m f join d on d.customer_id = f.customer_id
    group by 1, 2
  ),
  rows_ as (
    select c.cohort, c.size,
           (((extract(year from age(p.this_month, c.cohort)) * 12) + extract(month from age(p.this_month, c.cohort)))::int) as span
    from cohorts c, params p
  )
  select coalesce(jsonb_agg(jsonb_build_object(
      'cohort', to_char(r.cohort, 'YYYY-MM'),
      'size', r.size,
      'months', (
        select coalesce(jsonb_agg(round(100.0 * coalesce(a.n, 0) / nullif(r.size, 0), 1) order by k.k), '[]'::jsonb)
        from generate_series(0, r.span) as k(k)
        left join activity a on a.cohort = r.cohort and a.k = k.k)
    ) order by r.cohort), '[]'::jsonb)
  from rows_ r;
$$;

-- ─── analytics_customers ─────────────────────────────────────────────
-- new = first delivered order ever falls in the range; returning = delivered in
-- the range but first delivered order before it. avg_basket = mean orders.total
-- of delivered orders in the range. orders_per_customer = delivered orders /
-- customers who had one. by_day = one entry per Algiers day (empty days kept).
-- top = 10 customers by delivered orders then spend.

create or replace function public.analytics_customers(p_from timestamptz, p_to timestamptz)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_to timestamptz := coalesce(p_to, now());
  v_from timestamptz := coalesce(p_from, coalesce(p_to, now()) - interval '30 days');
  v_tmp timestamptz;
  v_new bigint; v_ret bigint; v_orders bigint; v_basket numeric; v_days jsonb; v_top jsonb;
begin
  if v_to < v_from then v_tmp := v_from; v_from := v_to; v_to := v_tmp; end if;
  if v_to = v_from then v_to := v_from + interval '1 day'; end if;

  select
    count(*) filter (where f.first_at >= v_from and f.first_at < v_to),
    count(*) filter (where f.first_at < v_from)
  into v_new, v_ret
  from public.console_first_delivered() f
  where exists (select 1 from orders o where o.customer_id = f.customer_id and o.status = 'delivered'
                  and o.delivered_at >= v_from and o.delivered_at < v_to);

  select count(*), coalesce(avg(o.total), 0)
  into v_orders, v_basket
  from orders o
  where o.status = 'delivered' and o.delivered_at >= v_from and o.delivered_at < v_to;

  select coalesce(jsonb_agg(jsonb_build_object(
      'day', to_char(g.d, 'YYYY-MM-DD'),
      'new', coalesce(x.n_new, 0),
      'returning', coalesce(x.n_ret, 0)) order by g.d), '[]'::jsonb)
  into v_days
  from generate_series(
         date_trunc('day', v_from at time zone 'Africa/Algiers'),
         date_trunc('day', (v_to - interval '1 microsecond') at time zone 'Africa/Algiers'),
         interval '1 day') as g(d)
  left join (
    select y.day,
           count(*) filter (where y.is_new) as n_new,
           count(*) filter (where not y.is_new) as n_ret
    from (
      select date_trunc('day', o.delivered_at at time zone 'Africa/Algiers') as day,
             o.customer_id,
             (date_trunc('day', f.first_at at time zone 'Africa/Algiers') = date_trunc('day', o.delivered_at at time zone 'Africa/Algiers')) as is_new
      from orders o join public.console_first_delivered() f on f.customer_id = o.customer_id
      where o.status = 'delivered' and o.delivered_at >= v_from and o.delivered_at < v_to
      group by 1, 2, 3
    ) y
    group by y.day
  ) x on x.day = g.d;

  select coalesce(jsonb_agg(jsonb_build_object(
      'id', t.customer_id, 'name', t.name, 'orders', t.orders, 'spent', t.spent)
      order by t.orders desc, t.spent desc, t.customer_id), '[]'::jsonb)
  into v_top
  from (
    select o.customer_id,
           coalesce(nullif(btrim(concat_ws(' ', u.first_name, u.last_name)), ''), u.phone_number, '') as name,
           count(*) as orders, round(sum(o.total), 2) as spent
    from orders o join users u on u.id = o.customer_id
    where o.status = 'delivered' and o.delivered_at >= v_from and o.delivered_at < v_to
    group by o.customer_id, u.first_name, u.last_name, u.phone_number
    order by 3 desc, 4 desc, 1
    limit 10
  ) t;

  return jsonb_build_object(
    'new', v_new,
    'returning', v_ret,
    'orders_per_customer', round(v_orders::numeric / nullif(v_new + v_ret, 0), 2),
    'avg_basket', round(v_basket, 2),
    'by_day', v_days,
    'top', v_top);
end;
$$;

-- ─── analytics_stores ────────────────────────────────────────────────
-- Stores with at least one order placed in the range, best sales first (max 200).
-- orders = placed; sales = delivered subtotal; reject_rate = % of placed orders
-- the store rejected; median_prep_min = median(prepared_at - accepted_at) of its
-- orders in the range (null when none); out_of_stock = products with stock <= 0 now.

create or replace function public.analytics_stores(p_from timestamptz, p_to timestamptz)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_to timestamptz := coalesce(p_to, now());
  v_from timestamptz := coalesce(p_from, coalesce(p_to, now()) - interval '30 days');
  v_tmp timestamptz;
  v jsonb;
begin
  if v_to < v_from then v_tmp := v_from; v_from := v_to; v_to := v_tmp; end if;
  if v_to = v_from then v_to := v_from + interval '1 day'; end if;

  select coalesce(jsonb_agg(jsonb_build_object(
      'id', x.id, 'name', x.name, 'city', x.city, 'orders', x.orders, 'sales', x.sales,
      'rating', x.rating, 'reject_rate', x.reject_rate, 'median_prep_min', x.prep,
      'out_of_stock', x.oos) order by x.sales desc, x.orders desc, x.id), '[]'::jsonb)
  into v
  from (
    select s.id, s.name, s.city,
           count(*) as orders,
           round(coalesce(sum(o.subtotal) filter (where o.status = 'delivered'), 0), 2) as sales,
           round(s.rating::numeric, 2) as rating,
           coalesce(round(100.0 * count(*) filter (where o.status = 'merchant_rejected' or o.merchant_status = 'rejected')
                          / nullif(count(*), 0), 1), 0) as reject_rate,
           round((percentile_cont(0.5) within group (
              order by extract(epoch from (o.prepared_at - o.accepted_at)) / 60.0
            ) filter (where o.prepared_at is not null and o.accepted_at is not null and o.prepared_at >= o.accepted_at))::numeric, 1) as prep,
           (select count(*) from store_products p where p.store_id = s.id and p.stock <= 0) as oos
    from orders o join stores s on s.id = o.store_id
    where o.created_at >= v_from and o.created_at < v_to
    group by s.id, s.name, s.city, s.rating
    order by 5 desc, 4 desc, s.id
    limit 200
  ) x;
  return v;
end;
$$;

-- ─── analytics_riders ────────────────────────────────────────────────
-- Riders with a trip (created) or a decline in the range, best earnings first (max 200).
-- trips / earnings = completed trips / their net_payout; cancel_rate = canceled /
-- (completed + canceled) trips, %; decline_count = rider_order_declines rows in
-- the range; rating = mean orders.rider_rating of orders they delivered in the
-- range (null when none); median_to_store_min = median(picked_up_at -
-- rider_assigned_at) over those orders (null when none).

create or replace function public.analytics_riders(p_from timestamptz, p_to timestamptz)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_to timestamptz := coalesce(p_to, now());
  v_from timestamptz := coalesce(p_from, coalesce(p_to, now()) - interval '30 days');
  v_tmp timestamptz;
  v jsonb;
begin
  if v_to < v_from then v_tmp := v_from; v_from := v_to; v_to := v_tmp; end if;
  if v_to = v_from then v_to := v_from + interval '1 day'; end if;

  select coalesce(jsonb_agg(jsonb_build_object(
      'id', x.rider_id, 'name', x.name, 'trips', x.trips, 'earnings', x.earnings,
      'cancel_rate', x.cancel_rate, 'decline_count', x.declines, 'rating', x.rating,
      'median_to_store_min', x.to_store) order by x.earnings desc, x.trips desc, x.rider_id), '[]'::jsonb)
  into v
  from (
    select r.rider_id,
           coalesce(nullif(btrim(concat_ws(' ', u.first_name, u.last_name)), ''), u.phone_number, '') as name,
           coalesce(t.completed, 0) as trips,
           round(coalesce(t.earnings, 0), 2) as earnings,
           coalesce(round(100.0 * coalesce(t.canceled, 0) / nullif(coalesce(t.completed, 0) + coalesce(t.canceled, 0), 0), 1), 0) as cancel_rate,
           coalesce(d.n, 0) as declines,
           round(q.rating, 2) as rating,
           round(q.to_store, 1) as to_store
    from (
      select rider_id from trips where created_at >= v_from and created_at < v_to
      union
      select rider_id from rider_order_declines where created_at >= v_from and created_at < v_to
    ) r
    join users u on u.id = r.rider_id
    left join (
      select rider_id,
             count(*) filter (where status = 'completed') as completed,
             count(*) filter (where status = 'canceled') as canceled,
             sum(net_payout) filter (where status = 'completed') as earnings
      from trips where created_at >= v_from and created_at < v_to group by 1
    ) t on t.rider_id = r.rider_id
    left join (
      select rider_id, count(*) as n from rider_order_declines
      where created_at >= v_from and created_at < v_to group by 1
    ) d on d.rider_id = r.rider_id
    left join lateral (
      select avg(o.rider_rating)::numeric as rating,
             (percentile_cont(0.5) within group (
                order by extract(epoch from (o.picked_up_at - o.rider_assigned_at)) / 60.0
              ) filter (where o.picked_up_at is not null and o.rider_assigned_at is not null and o.picked_up_at >= o.rider_assigned_at))::numeric as to_store
      from orders o
      where o.rider_id = r.rider_id and o.status = 'delivered'
        and o.delivered_at >= v_from and o.delivered_at < v_to
    ) q on true
    order by 4 desc, 3 desc, r.rider_id
    limit 200
  ) x;
  return v;
end;
$$;

-- ─── pos_overview ────────────────────────────────────────────────────
-- A store is on POS once it has a till session or a sale. p_days (1..90) is the
-- window of the *_7d columns, last_sale and the health rule.
--   tills_open  = sessions not revoked, not expired, used in the last 12 hours
--   features    = which POS modules the store has used: credit, expenses, flexy,
--                 repairs, suppliers (sorted)
--   flexy_failures = Flexy orders failed / rejected / expired in the window
--   health: inactive = no sale in the window; good = a sale in the last
--           least(3, p_days) days and no Flexy failure; warning = anything else.
--   kpis.need_help = stores with health warning; stores_open = stores with a till open.
-- Cancelled sales (cancelled_at) are never counted; a sale is total_amount - discount.

create or replace function public.pos_overview(p_days int default 7)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_days int := greatest(1, least(coalesce(p_days, 7), 90));
  v_today timestamptz := date_trunc('day', now() at time zone 'Africa/Algiers') at time zone 'Africa/Algiers';
  v_month timestamptz := date_trunc('month', now() at time zone 'Africa/Algiers') at time zone 'Africa/Algiers';
  v_win timestamptz;
  v_recent timestamptz;
  v_stores jsonb;
  v_kpis jsonb;
begin
  v_win := now() - make_interval(days => v_days);
  v_recent := now() - make_interval(days => least(3, v_days));

  with o as (
  with ids as (
    select store_id from pos_sessions
    union
    select store_id from pos_sales
  ),
  first_seen as (
    select i.store_id,
           least(
             (select min(created_at) from pos_sessions s where s.store_id = i.store_id),
             (select min(sale_date) from pos_sales p where p.store_id = i.store_id)) as first_at
    from ids i
  )
  select st.id as store_id, st.name, fs.first_at,
    (select count(*) from pos_sessions s
      where s.store_id = st.id and s.revoked_at is null and s.expires_at > now()
        and coalesce(s.last_used_at, s.created_at) > now() - interval '12 hours') as tills_open,
    coalesce((select sum(p.total_amount - p.discount) from pos_sales p
      where p.store_id = st.id and p.cancelled_at is null and p.sale_date >= v_today), 0) as sales_today,
    (select count(*) from pos_sales p
      where p.store_id = st.id and p.cancelled_at is null and p.sale_date >= v_today) as receipts_today,
    coalesce((select sum(p.total_amount - p.discount) from pos_sales p
      where p.store_id = st.id and p.cancelled_at is null and p.sale_date >= v_win), 0) as sales_7d,
    (select count(*) from pos_sales p
      where p.store_id = st.id and p.cancelled_at is null and p.sale_date >= v_win) as receipts_7d,
    (select max(p.sale_date) from pos_sales p where p.store_id = st.id and p.cancelled_at is null) as last_sale_at,
    array_remove(array[
      case when exists (select 1 from pos_sales p where p.store_id = st.id and p.payment_type = 'credit' and p.cancelled_at is null) then 'credit' end,
      case when exists (select 1 from pos_expenses e where e.store_id = st.id) then 'expenses' end,
      case when exists (select 1 from flexy_orders f where f.store_id = st.id) then 'flexy' end,
      case when exists (select 1 from pos_repair_jobs j where j.store_id = st.id) then 'repairs' end,
      case when exists (select 1 from pos_suppliers su where su.store_id = st.id) then 'suppliers' end
    ], null) as features,
    (select count(*) from flexy_orders f
      where f.store_id = st.id and f.created_at >= v_win and f.status in ('failed', 'rejected', 'expired')) as flexy_failures
  from first_seen fs join stores st on st.id = fs.store_id
  )
  select
   (select coalesce(jsonb_agg(jsonb_build_object(
      'store_id', o.store_id, 'name', o.name, 'tills_open', o.tills_open,
      'sales_today', round(o.sales_today, 2), 'sales_7d', round(o.sales_7d, 2),
      'receipts_7d', o.receipts_7d, 'last_sale_at', o.last_sale_at,
      'features', to_jsonb(o.features), 'flexy_failures', o.flexy_failures,
      'health', case
        when not exists (select 1 from pos_sales p where p.store_id = o.store_id and p.cancelled_at is null and p.sale_date >= v_win) then 'inactive'
        when o.last_sale_at >= v_recent and o.flexy_failures = 0 then 'good'
        else 'warning' end
    ) order by o.last_sale_at desc nulls last, o.store_id), '[]'::jsonb) from o),
   (select jsonb_build_object(
    'stores', count(*),
    'new_this_month', count(*) filter (where o.first_at >= v_month),
    'sales_today', round(coalesce(sum(o.sales_today), 0), 2),
    'receipts_today', coalesce(sum(o.receipts_today), 0),
    'tills_open', coalesce(sum(o.tills_open), 0),
    'stores_open', count(*) filter (where o.tills_open > 0),
    'need_help', count(*) filter (where
        exists (select 1 from pos_sales p where p.store_id = o.store_id and p.cancelled_at is null and p.sale_date >= v_win)
        and not (o.last_sale_at >= v_recent and o.flexy_failures = 0)))
   from o)
  into v_stores, v_kpis;
  return jsonb_build_object('kpis', v_kpis, 'stores', v_stores);
end;
$$;

-- ─── admin_search_stores ─────────────────────────────────────────────
-- q matches store name, owner name / phone, city, wilaya (folded, every word).
-- filter: all | open (is_open) | low_stock (a product at or under its min_stock,
-- else 5) | no_orders (no order placed in 30 days) | private. orders_30d =
-- orders placed in the last 30 days; sales_30d = delivered subtotal in them.
-- category = the store's first category slug; logo_url = logo, else the cover.
-- Order: name, id.

create or replace function public.admin_search_stores(
  p_q text default '',
  p_filter text default 'all',
  p_limit int default 50,
  p_offset int default 0
)
returns table (
  id uuid, name text, owner_name text, owner_phone text, city text, category text,
  logo_url text, products bigint, out_of_stock bigint, orders_30d bigint, sales_30d numeric,
  rating numeric, status text, is_open boolean, visibility text, total_count bigint
)
language sql
stable
security definer
set search_path = public
as $$
  with base as (
    select s.id, s.name,
           nullif(btrim(concat_ws(' ', u.first_name, u.last_name)), '') as owner_name,
           u.phone_number as owner_phone,
           s.city, s.wilaya, s.category_slugs[1] as category,
           coalesce(nullif(s.logo, ''), nullif(s.image, '')) as logo_url,
           s.rating, s.status::text as status, s.is_open, s.visibility::text as visibility,
           (select count(*) from store_products p where p.store_id = s.id) as products,
           (select count(*) from store_products p where p.store_id = s.id and p.stock <= 0) as out_of_stock,
           (select count(*) from orders o where o.store_id = s.id and o.created_at >= now() - interval '30 days') as orders_30d,
           coalesce((select sum(o.subtotal) from orders o
                      where o.store_id = s.id and o.status = 'delivered'
                        and o.delivered_at >= now() - interval '30 days'), 0) as sales_30d,
           exists (select 1 from store_products p
                    where p.store_id = s.id
                      and p.stock <= case when p.min_stock > 0 then p.min_stock else 5 end) as low_stock
    from stores s
    left join users u on u.id = s.owner_id
    where public.fold_search(concat_ws(' ', s.name, u.first_name, u.last_name, u.phone_number, s.city, s.wilaya))
          like all (public.console_like_words(p_q))
  ),
  filtered as (
    select * from base b
    where case coalesce(p_filter, 'all')
            when 'open' then b.is_open and b.status::text = 'active'
            when 'low_stock' then b.low_stock
            when 'no_orders' then b.orders_30d = 0
            when 'private' then b.visibility = 'private'
            else true end
  )
  select f.id, f.name, f.owner_name, f.owner_phone, f.city, f.category, f.logo_url,
         f.products, f.out_of_stock, f.orders_30d, round(f.sales_30d, 2),
         round(f.rating::numeric, 2), f.status, f.is_open, f.visibility,
         count(*) over () as total_count
  from filtered f
  order by f.name, f.id
  limit public.console_limit(p_limit)
  offset greatest(0, coalesce(p_offset, 0));
$$;

-- ─── admin_store_summary ─────────────────────────────────────────────
-- The list columns plus: phone, wilaya, address (location), description,
-- created_at, review_count, owner_id, orders_total, commission_owed, median_prep_min.
-- commission_owed = Blink's commission on the store's delivered sales (snapshotted
-- rates) minus completed dues payments, allocated like src/lib/merchant-dues.ts
-- allocateDues: payments naming the store count against it; lump / unassigned
-- payments of the owner are spread over the owner's stores, primary first then
-- oldest. Never negative. median_prep_min = median(prepared_at - accepted_at) in
-- the last 30 days (null when none). Returns null when the store does not exist.

create or replace function public.admin_store_summary(p_store uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  s record;
  v_owed numeric := 0;
  v_prep numeric;
  v_unassigned numeric := 0;
begin
  select st.*, nullif(btrim(concat_ws(' ', u.first_name, u.last_name)), '') as owner_name, u.phone_number as owner_phone
  into s
  from stores st left join users u on u.id = st.owner_id
  where st.id = p_store;
  if not found then return null; end if;

  if s.owner_id is not null then
    select coalesce(sum(m.amount), 0) into v_unassigned
    from merchant_dues_payments m
    where m.merchant_id = s.owner_id and m.status = 'completed'
      and (m.store_id is null or not exists (select 1 from stores x where x.id = m.store_id and x.owner_id = s.owner_id));

    select coalesce(max(z.owed_final), 0) into v_owed
    from (
      select z1.store_id,
             least(z1.owed_pos, greatest(0, v_unassigned - coalesce(sum(z1.owed_pos) over (order by z1.ord rows between unbounded preceding and 1 preceding), 0))) as take,
             greatest(0, z1.owed - least(z1.owed_pos, greatest(0, v_unassigned - coalesce(sum(z1.owed_pos) over (order by z1.ord rows between unbounded preceding and 1 preceding), 0)))) as owed_final
      from (
        select x.id as store_id,
               row_number() over (order by x.is_primary desc, x.created_at, x.id) as ord,
               public.console_store_commission(x.id) - coalesce((
                 select sum(m.amount) from merchant_dues_payments m
                 where m.store_id = x.id and m.status = 'completed'), 0) as owed,
               greatest(0, public.console_store_commission(x.id) - coalesce((
                 select sum(m.amount) from merchant_dues_payments m
                 where m.store_id = x.id and m.status = 'completed'), 0)) as owed_pos
        from stores x where x.owner_id = s.owner_id
      ) z1
    ) z
    where z.store_id = p_store;
  else
    select greatest(0, public.console_store_commission(p_store) - coalesce((
      select sum(m.amount) from merchant_dues_payments m
      where m.store_id = p_store and m.status = 'completed'), 0)) into v_owed;
  end if;

  select round((percentile_cont(0.5) within group (
           order by extract(epoch from (o.prepared_at - o.accepted_at)) / 60.0))::numeric, 1)
  into v_prep
  from orders o
  where o.store_id = p_store and o.created_at >= now() - interval '30 days'
    and o.prepared_at is not null and o.accepted_at is not null and o.prepared_at >= o.accepted_at;

  return jsonb_build_object(
    'id', s.id,
    'name', s.name,
    'owner_id', s.owner_id,
    'owner_name', s.owner_name,
    'owner_phone', s.owner_phone,
    'city', s.city,
    'wilaya', s.wilaya,
    'address', s.location,
    'phone', s.phone,
    'description', s.description,
    'category', s.category_slugs[1],
    'logo_url', coalesce(nullif(s.logo, ''), nullif(s.image, '')),
    'products', (select count(*) from store_products p where p.store_id = s.id),
    'out_of_stock', (select count(*) from store_products p where p.store_id = s.id and p.stock <= 0),
    'orders_total', (select count(*) from orders o where o.store_id = s.id),
    'orders_30d', (select count(*) from orders o where o.store_id = s.id and o.created_at >= now() - interval '30 days'),
    'sales_30d', round(coalesce((select sum(o.subtotal) from orders o
                      where o.store_id = s.id and o.status = 'delivered'
                        and o.delivered_at >= now() - interval '30 days'), 0), 2),
    'rating', round(s.rating::numeric, 2),
    'review_count', s.review_count,
    'status', s.status::text,
    'is_open', s.is_open,
    'visibility', s.visibility::text,
    'created_at', s.created_at,
    'commission_owed', round(v_owed, 2),
    'median_prep_min', v_prep);
end;
$$;

-- ─── admin_search_products ───────────────────────────────────────────
-- q matches title, brand, barcode (store_products.search_text, folded, every
-- word) or the store name. p_store null = every store. filter: all |
-- out_of_stock (stock <= 0) | pending (review_status = 'pending').
-- image_url = image, else the first photo. Order: title, id.

create or replace function public.admin_search_products(
  p_q text default '',
  p_store uuid default null,
  p_filter text default 'all',
  p_limit int default 50,
  p_offset int default 0
)
returns table (
  id uuid, title text, image_url text, store_id uuid, store_name text, price numeric,
  blink_price numeric, stock numeric, sold_by text, review_status text, total_count bigint
)
language sql
stable
security definer
set search_path = public
as $$
  select p.id, p.title,
         coalesce(nullif(p.image, ''), p.photos[1]) as image_url,
         p.store_id, s.name as store_name, p.price, p.blink_price, p.stock, p.sold_by,
         p.review_status::text,
         count(*) over () as total_count
  from store_products p
  join stores s on s.id = p.store_id
  where (p_store is null or p.store_id = p_store)
    and public.fold_search(coalesce(nullif(p.search_text, ''), p.title) || ' ' || s.name)
        like all (public.console_like_words(p_q))
    and case coalesce(p_filter, 'all')
          when 'out_of_stock' then p.stock <= 0
          when 'pending' then p.review_status = 'pending'
          else true end
  order by p.title, p.id
  limit public.console_limit(p_limit)
  offset greatest(0, coalesce(p_offset, 0));
$$;

-- ─── admin_search_people ─────────────────────────────────────────────
-- Replaces the customers / merchants / users lists. kind: customer | merchant
-- (both: no console staff, as the pages do) | rider | agent | staff | all (also
-- '' / null: every account). q matches name, phone (spaces and dashes ignored),
-- email and the BK-.. display id. p_wilaya matches users.wilaya (name, folded)
-- or wilaya_code. display_id = the role profile's id (BK-CU / BK-MR / BK-RR /
-- BK-AG, by the account's active role). Newest first, id as tie-break.

create or replace function public.admin_search_people(
  p_q text default '',
  p_kind text default 'all',
  p_wilaya text default null,
  p_limit int default 50,
  p_offset int default 0
)
returns table (
  id uuid, first_name text, last_name text, email text, phone_number text, role text,
  staff_role text, gender text, birthday date, wilaya text, wilaya_code text, address text,
  profile_picture text, display_id text, created_at timestamptz, total_count bigint
)
language sql
stable
security definer
set search_path = public
as $$
  with q as (
    select public.console_like_words(p_q) as words,
           public.console_like_words(regexp_replace(coalesce(p_q, ''), '[\s-]', '', 'g')) as phone_words,
           nullif(trim(coalesce(p_wilaya, '')), '') as wilaya
  ),
  people as (
    select u.id, u.first_name, u.last_name, u.email, u.phone_number, u.role::text as role,
           u.staff_role::text as staff_role, u.gender::text as gender, u.birthday, u.wilaya, u.wilaya_code,
           u.address, u.profile_picture,
           case u.role::text
             when 'customer' then (select cp.customer_id from customer_profiles cp where cp.user_id = u.id)
             when 'merchant' then (select mp.merchant_id from merchant_profiles mp where mp.user_id = u.id)
             when 'rider' then (select rp.rider_id from rider_profiles rp where rp.user_id = u.id)
             when 'agent' then (select ap.agent_id from agent_profiles ap where ap.user_id = u.id)
           end as display_id,
           u.created_at
    from users u, q
    where case lower(coalesce(nullif(trim(p_kind), ''), 'all'))
            when 'customer' then u.role = 'customer' and u.staff_role is null
            when 'merchant' then u.role = 'merchant' and u.staff_role is null
            when 'rider' then u.role = 'rider' and u.staff_role is null
            when 'agent' then u.role = 'agent' and u.staff_role is null
            when 'staff' then u.staff_role is not null
            else true end
      and (q.wilaya is null or public.fold_search(u.wilaya) = public.fold_search(q.wilaya) or u.wilaya_code = q.wilaya)
  )
  select p.id, p.first_name, p.last_name, p.email, p.phone_number, p.role, p.staff_role, p.gender,
         p.birthday, p.wilaya, p.wilaya_code, p.address, p.profile_picture, p.display_id, p.created_at,
         count(*) over () as total_count
  from people p, q
  where public.fold_search(concat_ws(' ', p.first_name, p.last_name, p.email, p.phone_number, p.display_id))
          like all (q.words)
     or (cardinality(q.phone_words) > 0 and replace(coalesce(p.phone_number, ''), ' ', '') like all (q.phone_words))
  order by p.created_at desc, p.id desc
  limit public.console_limit(p_limit)
  offset greatest(0, coalesce(p_offset, 0));
$$;

-- ─── admin_search_trips ──────────────────────────────────────────────
-- Replaces the trips list. q matches display id (TRP-...), rider name / phone,
-- customer name / phone, pickup / dropoff label and address. p_statuses = a
-- subset of upcoming | completed | under_review | canceled (null / empty = all).
-- p_from / p_to filter trips.created_at, [from, to). Newest first, id tie-break.

create or replace function public.admin_search_trips(
  p_q text default '',
  p_statuses text[] default null,
  p_from timestamptz default null,
  p_to timestamptz default null,
  p_limit int default 50,
  p_offset int default 0
)
returns table (
  id uuid, display_id text, status text, rider_id uuid, rider_name text, customer_id uuid,
  customer_name text, pickup_label text, pickup_address text, dropoff_label text,
  dropoff_address text, distance_km numeric, duration_minutes int, estimated_payout numeric,
  net_payout numeric, commission_rate numeric, penalty_amount numeric, dispute_status text,
  cancellation_reason text, order_id uuid, created_at timestamptz, updated_at timestamptz,
  total_count bigint
)
language sql
stable
security definer
set search_path = public
as $$
  select t.id, t.display_id, t.status::text, t.rider_id,
         nullif(btrim(concat_ws(' ', ru.first_name, ru.last_name)), '') as rider_name,
         t.customer_id,
         nullif(btrim(concat_ws(' ', cu.first_name, cu.last_name)), '') as customer_name,
         t.pickup_label, t.pickup_address, t.dropoff_label, t.dropoff_address,
         t.distance_km, t.duration_minutes, t.estimated_payout, t.net_payout, t.commission_rate,
         t.penalty_amount, t.dispute_status::text, t.cancellation_reason, t.order_id,
         t.created_at, t.updated_at,
         count(*) over () as total_count
  from trips t
  join users ru on ru.id = t.rider_id
  join users cu on cu.id = t.customer_id
  where (p_statuses is null or cardinality(p_statuses) = 0 or t.status::text = any (p_statuses))
    and (p_from is null or t.created_at >= p_from)
    and (p_to is null or t.created_at < p_to)
    and public.fold_search(concat_ws(' ', t.display_id, ru.first_name, ru.last_name, ru.phone_number,
          cu.first_name, cu.last_name, cu.phone_number, t.pickup_label, t.pickup_address,
          t.dropoff_label, t.dropoff_address))
        like all (public.console_like_words(p_q))
  order by t.created_at desc, t.id desc
  limit public.console_limit(p_limit)
  offset greatest(0, coalesce(p_offset, 0));
$$;

-- ─── Grants: service role only ───────────────────────────────────────

revoke all on function public.console_like_words(text) from public, anon, authenticated;
revoke all on function public.console_first_delivered() from public, anon, authenticated;
revoke all on function public.console_limit(int) from public, anon, authenticated;
revoke all on function public.console_period_kpis(timestamptz, timestamptz, text) from public, anon, authenticated;
revoke all on function public.console_store_commission(uuid) from public, anon, authenticated;
revoke all on function public.analytics_overview(timestamptz, timestamptz, text) from public, anon, authenticated;
revoke all on function public.analytics_retention(int) from public, anon, authenticated;
revoke all on function public.analytics_customers(timestamptz, timestamptz) from public, anon, authenticated;
revoke all on function public.analytics_stores(timestamptz, timestamptz) from public, anon, authenticated;
revoke all on function public.analytics_riders(timestamptz, timestamptz) from public, anon, authenticated;
revoke all on function public.pos_overview(int) from public, anon, authenticated;
revoke all on function public.admin_search_stores(text, text, int, int) from public, anon, authenticated;
revoke all on function public.admin_store_summary(uuid) from public, anon, authenticated;
revoke all on function public.admin_search_products(text, uuid, text, int, int) from public, anon, authenticated;
revoke all on function public.admin_search_people(text, text, text, int, int) from public, anon, authenticated;
revoke all on function public.admin_search_trips(text, text[], timestamptz, timestamptz, int, int) from public, anon, authenticated;

grant execute on function public.console_like_words(text) to service_role;
grant execute on function public.console_first_delivered() to service_role;
grant execute on function public.console_limit(int) to service_role;
grant execute on function public.console_period_kpis(timestamptz, timestamptz, text) to service_role;
grant execute on function public.console_store_commission(uuid) to service_role;
grant execute on function public.analytics_overview(timestamptz, timestamptz, text) to service_role;
grant execute on function public.analytics_retention(int) to service_role;
grant execute on function public.analytics_customers(timestamptz, timestamptz) to service_role;
grant execute on function public.analytics_stores(timestamptz, timestamptz) to service_role;
grant execute on function public.analytics_riders(timestamptz, timestamptz) to service_role;
grant execute on function public.pos_overview(int) to service_role;
grant execute on function public.admin_search_stores(text, text, int, int) to service_role;
grant execute on function public.admin_store_summary(uuid) to service_role;
grant execute on function public.admin_search_products(text, uuid, text, int, int) to service_role;
grant execute on function public.admin_search_people(text, text, text, int, int) to service_role;
grant execute on function public.admin_search_trips(text, text[], timestamptz, timestamptz, int, int) to service_role;

-- ─── SQL tests (run by hand on a scratch database, not by the migration) ──
-- select analytics_overview(now() - interval '7 days', now(), null);       -- 7 day buckets, kpis, top_stores
-- select analytics_overview(now() - interval '60 days', now(), 'Alger');   -- weekly buckets, one wilaya
-- select analytics_retention(6);                                           -- cohorts newest last
-- select analytics_customers(now() - interval '30 days', now());
-- select analytics_stores(now() - interval '30 days', now());
-- select analytics_riders(now() - interval '30 days', now());
-- select pos_overview(7);
-- select * from admin_search_stores('100%_', 'all', 500, -3);              -- wildcards are literal, limit clamped to 200
-- select admin_store_summary('00000000-0000-0000-0000-000000000000');      -- null
-- select * from admin_search_products('زيت', null, 'out_of_stock', 20, 0);
-- select * from admin_search_people('0550 12', 'customer', null, 20, 0);
-- select * from admin_search_trips('', array['completed'], null, null, 20, 0);
