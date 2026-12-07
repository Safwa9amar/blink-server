-- Packs sold per channel (the Blink app / the shop's till). ADDITIVE ONLY: every existing pack keeps selling in
-- both places at the same price, exactly as before.
--   sell_online           the pack is offered on the Blink app (marketplace + customer orders)
--   sell_pos              the pack is offered at the till (Blink POS)
--   pos_discount_percent  the % discount applied at the till; NULL = same discount as online
-- At least one of sell_online / sell_pos must stay true (a pack off everywhere is status = 'inactive'); the
-- server enforces it (code pack_channel_required), so it is not a CHECK here.
ALTER TABLE public.store_packs
  ADD COLUMN IF NOT EXISTS sell_online boolean NOT NULL DEFAULT true,   -- sold on the Blink app
  ADD COLUMN IF NOT EXISTS sell_pos boolean NOT NULL DEFAULT true,      -- sold at the till
  ADD COLUMN IF NOT EXISTS pos_discount_percent integer                 -- till discount %, NULL = the online discount
    CONSTRAINT store_packs_pos_discount_percent_check CHECK (pos_discount_percent BETWEEN 0 AND 100);
