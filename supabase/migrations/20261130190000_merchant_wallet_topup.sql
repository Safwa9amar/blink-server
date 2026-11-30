-- Merchant wallet funding: self-service online top-up (Chargily Pay) from Blink POS.
--  - payment purpose `merchant_wallet_topup` (payments.ref_id = a server-made intent uuid;
--    the net credit + fees live in payments.metadata);
--  - ledger kind `topup_online` (the credit posted when the payment is fulfilled).
-- Staff credits already exist as kind `adjustment`.

alter type public.payment_purpose add value if not exists 'merchant_wallet_topup';

alter table public.blink_wallet_entries drop constraint if exists blink_wallet_entries_kind_check;
alter table public.blink_wallet_entries add constraint blink_wallet_entries_kind_check check (kind in (
  'opening_balance', 'deposit', 'withdrawal', 'trip', 'challenge_reward',
  'offer_bonus', 'adjustment', 'reversal', 'flexy_purchase', 'flexy_refund', 'topup_online'
));

