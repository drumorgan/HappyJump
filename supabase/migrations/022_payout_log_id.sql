-- Torn log entry of the cash send that paid an OD payout. Unique, so one send
-- can never settle two policies.
ALTER TABLE transactions ADD COLUMN IF NOT EXISTS payout_log_id text;
CREATE UNIQUE INDEX IF NOT EXISTS idx_transactions_payout_log_id
  ON transactions (payout_log_id) WHERE payout_log_id IS NOT NULL;
