-- Customer discovery rankings (blink-server only; service role).
--
-- 1. promotion_popularity(): per promotion, how many coupons customers took
--    (issued) and how many of those paid for an order that stood (used).
--    Home "Top deals" ranks promos and deals together by it
--    (GET /promotions?sort=top).
-- 2. store_order_counts(p_since): per store, the orders placed since p_since
--    that stood. Marketplace "Trending stores" ranks by it
--    (GET /marketplace/stores?sort=trending).

create or replace function public.promotion_popularity()
returns table (promotion_id uuid, issued int, used int)
language sql
stable
security invoker
set search_path = public
as $$
  select cc.promotion_id,
         count(distinct cc.id)::int as issued,
         count(distinct o.id)::int as used
    from customer_coupons cc
    left join orders o
      on o.coupon_id = cc.id
     and o.status not in ('canceled', 'merchant_rejected')
   where cc.promotion_id is not null
   group by cc.promotion_id;
$$;

create or replace function public.store_order_counts(p_since timestamptz)
returns table (store_id uuid, orders int)
language sql
stable
security invoker
set search_path = public
as $$
  select o.store_id, count(*)::int as orders
    from orders o
   where o.store_id is not null
     and o.created_at >= p_since
     and o.status not in ('canceled', 'merchant_rejected')
   group by o.store_id;
$$;

revoke execute on function public.promotion_popularity() from public, anon, authenticated;
revoke execute on function public.store_order_counts(timestamptz) from public, anon, authenticated;
grant execute on function public.promotion_popularity() to service_role;
grant execute on function public.store_order_counts(timestamptz) to service_role;
